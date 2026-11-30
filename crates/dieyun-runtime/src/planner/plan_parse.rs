use serde_json::{json, Value};

use super::types::{Plan, ReviewResult, Subtask, WorkerJobOut, WorkerResultInput};

pub fn extract_json_block(text: &str) -> Option<Value> {
    let raw = text.trim();
    if raw.is_empty() {
        return None;
    }
    let mut candidates: Vec<String> = Vec::new();
    for cap in regex_lite_find_json_fences(raw) {
        candidates.push(cap);
    }
    candidates.push(raw.to_string());
    if let Some(start) = raw.find('{') {
        if let Some(end) = raw.rfind('}') {
            if end > start {
                candidates.push(raw[start..=end].to_string());
            }
        }
    }
    for cand in candidates {
        for s in [cand.as_str(), strip_loose_json(&cand).as_str()] {
            if let Ok(v) = serde_json::from_str::<Value>(s) {
                return Some(v);
            }
        }
    }
    None
}

fn regex_lite_find_json_fences(raw: &str) -> Vec<String> {
    let mut out = Vec::new();
    // 直接扫原文：`` ``` `` 是纯 ASCII，**不需要也不允许**先 `to_lowercase()`。
    // 旧实现拿小写化后的字符串找位置、再用同一个偏移去切原文 —— 小写化会改变字节长度
    // （`İ` 2→3、`ẞ` 3→2），于是 `&raw[start..]` / `lower[i..]` 撞上非字符边界直接 panic，
    // 而输入完全由上游模型决定。
    let mut i = 0;
    while let Some(idx) = raw[i..].find("```") {
        let start = i + idx + 3;
        let rest = &raw[start..];
        let after_tick = rest.trim_start();
        let content_start = start + (rest.len() - after_tick.len());
        if let Some(end_idx) = after_tick.find("```") {
            let inner = after_tick[..end_idx].trim();
            let inner = inner
                .strip_prefix("json")
                .or_else(|| inner.strip_prefix("JSON"))
                .unwrap_or(inner)
                .trim();
            if !inner.is_empty() {
                out.push(inner.to_string());
            }
            i = content_start + end_idx + 3;
        } else {
            break;
        }
    }
    out
}

fn strip_loose_json(text: &str) -> String {
    text.replace(['\u{201c}', '\u{201d}'], "\"")
        .replace(['\u{2018}', '\u{2019}'], "'")
        .replace(",}", "}")
        .replace(",]", "]")
}

/// 归一执行器名。第二个返回值 = **用了兜底**（模型给了不认识的名字）。
///
/// 为什么兜底必须能被上层看见：`workers.rs` 按 worker 分组，分组既是「分批依据」也是
/// 「并行依据」。名字认不出就一律塌成 `"A"`，于是多路计划**静默折叠成单 worktree 串行队列**
/// （模型写「执行器B」「前端」都会命中这条兜底），界面上一个字的异常都没有（2026-11-19 审计）。
pub fn normalize_worker_id_checked(raw: &str) -> (String, bool) {
    let w = raw.trim().to_uppercase();
    if w.len() == 1 && w.chars().next().unwrap().is_ascii_uppercase() && w <= "F".to_string() {
        return (w, false);
    }
    if w.starts_with('W') && w[1..].chars().all(|c| c.is_ascii_digit()) {
        return (w, false);
    }
    if w.contains("-BN") {
        return (w, false);
    }
    // 空名字不算「认不出」（模型干脆没写），非空但不认识才算兜底。
    ("A".into(), !w.is_empty())
}

pub fn normalize_worker_id(raw: &str) -> String {
    normalize_worker_id_checked(raw).0
}

pub fn normalize_agent_type(raw: &str) -> String {
    match raw.trim().to_lowercase().as_str() {
        "explore" => "explore".into(),
        "shell" => "shell".into(),
        "build" => "build".into(),
        _ => "build".into(),
    }
}

pub fn worker_job_needs_best_of_n(plan: &Plan, job: &WorkerJobOut) -> bool {
    plan.best_of_n > 1
        && job
            .tasks
            .iter()
            .any(|t| normalize_agent_type(&t.agent_type) == "build")
}

pub fn parse_completed_outputs(
    value: Option<&Value>,
) -> (std::collections::HashSet<String>, Vec<WorkerResultInput>) {
    use std::collections::HashSet;
    let mut ids = HashSet::new();
    let mut results = Vec::new();
    let Some(arr) = value.and_then(|v| v.as_array()) else {
        return (ids, results);
    };
    for o in arr {
        let id = o
            .get("id")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        if id.is_empty() {
            continue;
        }
        ids.insert(id.clone());
        results.push(WorkerResultInput {
            id,
            worker: o
                .get("worker")
                .and_then(|v| v.as_str())
                .unwrap_or("A")
                .to_string(),
            subagent_id: o
                .get("subagentId")
                .or_else(|| o.get("subagent_id"))
                .and_then(|v| v.as_str())
                .map(String::from),
            output: o.get("output").and_then(|v| v.as_str()).map(String::from),
            error: o.get("error").and_then(|v| v.as_str()).map(String::from),
        });
    }
    (ids, results)
}

fn normalize_one_subtask(
    raw: &Value,
    worker_seq: &mut std::collections::HashMap<String, u32>,
    notes: &mut Vec<String>,
) -> Option<Subtask> {
    let obj = raw.as_object()?;
    let instruction = obj
        .get("instruction")
        .or_else(|| obj.get("prompt"))
        .or_else(|| obj.get("description"))
        .or_else(|| obj.get("desc"))
        .or_else(|| obj.get("content"))
        .or_else(|| obj.get("task"))
        .or_else(|| obj.get("detail"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    if instruction.is_empty() {
        return None;
    }
    let raw_worker = obj
        .get("worker")
        .or_else(|| obj.get("executor"))
        .or_else(|| obj.get("assignee"))
        .and_then(|v| v.as_str())
        .unwrap_or("A");
    let (worker, defaulted) = normalize_worker_id_checked(raw_worker);
    if defaulted {
        // 这里就把事实记下来：认不出的名字塌成 A 之后，上层再也看不出「它原本分了 4 路」。
        let id_hint = obj
            .get("id")
            .or_else(|| obj.get("taskId"))
            .and_then(|v| v.as_str())
            .unwrap_or("(无 id)");
        let note = format!(
            "子任务 {id_hint} 的执行器名「{}」无法识别，已归到执行器 {worker}（多路计划可能因此变成单路串行）",
            raw_worker.trim()
        );
        if !notes.contains(&note) {
            notes.push(note);
        }
    }
    let seq = worker_seq.entry(worker.clone()).or_insert(0);
    *seq += 1;
    let id = obj
        .get("id")
        .or_else(|| obj.get("taskId"))
        .or_else(|| obj.get("task_id"))
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| format!("{worker}{seq}"));
    let title = obj
        .get("title")
        .or_else(|| obj.get("name"))
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| instruction.chars().take(48).collect());
    let expected_output = obj
        .get("expectedOutput")
        .or_else(|| obj.get("expected_output"))
        .or_else(|| obj.get("output"))
        .or_else(|| obj.get("deliverable"))
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| instruction.to_string());
    let agent_type = normalize_agent_type(
        obj.get("agentType")
            .or_else(|| obj.get("agent_type"))
            .or_else(|| obj.get("type"))
            .and_then(|v| v.as_str())
            .unwrap_or("build"),
    );
    Some(Subtask {
        id,
        worker,
        title,
        instruction: instruction.to_string(),
        expected_output,
        agent_type,
    })
}

fn normalize_todo_list(
    raw: Option<&Value>,
    subtasks: &[Subtask],
    plan_summary: &str,
) -> Vec<String> {
    let mut todos: Vec<String> = raw
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|x| x.as_str().map(|s| s.trim().to_string()))
                .filter(|s| !s.is_empty())
                .take(20)
                .collect()
        })
        .unwrap_or_default();
    if !todos.is_empty() {
        return todos;
    }
    todos = subtasks
        .iter()
        .filter_map(|st| {
            let t = if st.title.is_empty() {
                st.instruction.clone()
            } else {
                st.title.clone()
            };
            let t = t.trim().to_string();
            if t.is_empty() {
                None
            } else {
                Some(t)
            }
        })
        .take(8)
        .collect();
    if !todos.is_empty() {
        return todos;
    }
    let summary = plan_summary.trim();
    if summary.is_empty() {
        vec!["完成用户请求并交付结果".into()]
    } else {
        vec![summary.to_string()]
    }
}

pub fn normalize_plan_payload(parsed: &Value, _user_text: &str, notes: &mut Vec<String>) -> Option<Plan> {
    if let Some(arr) = parsed.as_array() {
        let mut worker_seq = std::collections::HashMap::new();
        let subtasks: Vec<Subtask> = arr
            .iter()
            .filter_map(|item| normalize_one_subtask(item, &mut worker_seq, notes))
            .collect();
        if subtasks.is_empty() {
            return None;
        }
        return Some(Plan {
            plan_summary: "任务执行".into(),
            todos: normalize_todo_list(None, &subtasks, "任务执行"),
            subtasks,
            best_of_n: 0,
            fallback: false,
        });
    }
    let obj = parsed.as_object()?;
    let mut subtasks_raw = obj
        .get("subtasks")
        .or_else(|| obj.get("tasks"))
        .or_else(|| obj.get("steps"))
        .or_else(|| obj.get("subTasks"))
        .or_else(|| obj.get("children"));
    if subtasks_raw.is_none() {
        if let Some(plan) = obj.get("plan").and_then(|p| p.as_object()) {
            subtasks_raw = plan.get("subtasks").or_else(|| plan.get("tasks"));
        }
    }
    let subtasks: Vec<Subtask> = if let Some(arr) = subtasks_raw.and_then(|v| v.as_array()) {
        let mut worker_seq = std::collections::HashMap::new();
        arr.iter()
            .filter_map(|raw| normalize_one_subtask(raw, &mut worker_seq, notes))
            .collect()
    } else if obj.contains_key("instruction")
        || obj.contains_key("title")
        || obj.contains_key("description")
    {
        let mut worker_seq = std::collections::HashMap::new();
        normalize_one_subtask(parsed, &mut worker_seq, notes)
            .into_iter()
            .collect()
    } else {
        return None;
    };
    if subtasks.is_empty() {
        return None;
    }
    let plan_summary = obj
        .get("planSummary")
        .or_else(|| obj.get("summary"))
        .or_else(|| obj.get("title"))
        .or_else(|| obj.get("overview"))
        .and_then(|v| v.as_str())
        .unwrap_or("任务执行")
        .trim()
        .to_string();
    let nested = obj.get("plan").and_then(|p| p.as_object());
    let raw_todos = obj
        .get("todos")
        .or_else(|| obj.get("todoList"))
        .or_else(|| obj.get("todo_list"))
        .or_else(|| obj.get("checklist"))
        .or_else(|| nested.and_then(|p| p.get("todos")))
        .or_else(|| nested.and_then(|p| p.get("todoList")))
        .or_else(|| nested.and_then(|p| p.get("checklist")));
    let best_of_n = obj
        .get("bestOfN")
        .or_else(|| obj.get("best_of_n"))
        .and_then(|v| v.as_u64())
        .unwrap_or(0) as u32;
    let best_of_n = best_of_n.min(3);
    Some(Plan {
        plan_summary,
        todos: normalize_todo_list(raw_todos, &subtasks, &subtasks[0].title),
        subtasks,
        best_of_n: if best_of_n > 1 { best_of_n } else { 0 },
        fallback: false,
    })
}

/// 解析计划 + **归一改写记录**（目前只记「执行器名认不出、已折叠到 A」这类静默降级）。
///
/// 为什么要分开返回：调用方（`run.rs`）要把它写进 trace。多路计划被折叠成单路串行时，
/// 界面/日志里必须留一句话，否则只能靠猜「为什么这次只有一条执行流」（2026-11-19 审计）。
pub fn try_parse_plan_from_content_notes(
    content: &str,
    user_text: &str,
) -> (Option<Plan>, Vec<String>) {
    let mut notes: Vec<String> = Vec::new();
    let plan = extract_json_block(content)
        .and_then(|p| normalize_plan_payload(&p, user_text, &mut notes));
    (plan, notes)
}

pub fn build_fallback_plan(user_text: &str) -> Plan {
    let brief: String = user_text.chars().take(4000).collect();
    let brief = if brief.trim().is_empty() {
        "完成用户任务".to_string()
    } else {
        brief
    };
    Plan {
        plan_summary: "单步执行（规划输出未通过校验，已自动降级为单任务）".into(),
        todos: vec![
            "理解用户请求".into(),
            "完成必要修改或操作".into(),
            "验证结果并汇报".into(),
        ],
        subtasks: vec![Subtask {
            id: "A1".into(),
            worker: "A".into(),
            title: "执行用户任务".into(),
            instruction: format!(
                "请根据以下用户请求完成工作（含图片/附件说明时一并处理）：\n\n{brief}"
            ),
            expected_output: "完成用户请求，并给出可验收的结果摘要".into(),
            agent_type: "build".into(),
        }],
        best_of_n: 0,
        fallback: true,
    }
}

/// 评审模型的输出解析。
///
/// **验收只有一个方向**：拿不到明确的 `true` 就不放行。旧实现把 `accepted` 缺省成
/// `true`、解析失败也 `true`，于是「不合法输出」被当成验收通过，重试闸门整层失效：
/// `{"accepted":"false","retry":[…]}`（字符串 `"false"`）→ `as_bool()` 得 None →
/// accepted=true → 短路掉 retry，坏产出直接进汇总，UI 还显示「需重试」却什么都没重试。
pub fn parse_review_content(content: &str) -> ReviewResult {
    let parsed = extract_json_block(content);
    // 评审提示词允许把结论套在 `{"review":{…}}` 里（示例就是嵌套形状），两处都认。
    let scope = parsed
        .as_ref()
        .and_then(|p| p.get("review").filter(|v| v.is_object()))
        .or(parsed.as_ref());
    let verdict = scope.and_then(|p| p.get("accepted"));
    // 连 `accepted` 键都没有 ⇒ 验收模型**没给判定**（空串 / 截断 / 把工具调用当正文吐）。
    // 这与「判了 false」必须分开：前者要重问，后者的 notes/retry 才是有效结论。
    let unusable = verdict.is_none();
    let accepted = verdict.map(is_truthy).unwrap_or(false);
    let retry = scope
        .and_then(|p| p.get("retry"))
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    let notes = if unusable {
        // 原始文本（常常是半截工具调用标记）不能当「验收说明」交给用户：
        // 它会原样出现在交付正文里，看着像系统坏了却又不提供任何结论。
        // 诊断用的原始片段由调用方写进 trace。
        String::new()
    } else {
        scope
            .and_then(|p| p.get("notes"))
            .and_then(|v| v.as_str())
            .unwrap_or(content)
            .to_string()
    };
    ReviewResult {
        accepted,
        retry,
        notes,
        unusable,
    }
}

/// `accepted` 的取值归一：模型常把布尔写成字符串/数字。
///
/// 只认「明确通过」的一小组写法；其余（含 `"false"`、`"no"`、`0`、null）一律视为未通过 ——
/// 宁可多问一次，也不要让坏产出静默通过。
fn is_truthy(value: &Value) -> bool {
    match value {
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().map(|f| f > 0.0).unwrap_or(false),
        Value::String(s) => {
            let t = s.trim().to_ascii_lowercase();
            matches!(t.as_str(), "true" | "1" | "yes" | "pass" | "passed")
        }
        _ => false,
    }
}

pub fn collect_workers_from_plan(subtasks: &[Subtask]) -> Vec<String> {
    let mut set = std::collections::BTreeSet::new();
    for st in subtasks {
        set.insert(st.worker.clone());
    }
    set.into_iter().collect()
}

pub fn plan_to_json(plan: &Plan) -> Value {
    json!({
        "planSummary": plan.plan_summary,
        "todos": plan.todos,
        "bestOfN": plan.best_of_n,
        "fallback": plan.fallback,
        "subtasks": plan.subtasks.iter().map(|st| json!({
            "id": st.id,
            "worker": st.worker,
            "title": st.title,
            "instruction": st.instruction,
            "expectedOutput": st.expected_output,
            "agentType": st.agent_type,
        })).collect::<Vec<_>>(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_plan_json_block() {
        let raw = r#"```json
{"planSummary":"test","subtasks":[{"id":"A1","worker":"A","title":"t","instruction":"do it","expectedOutput":"done"}]}
```"#;
        let plan = try_parse_plan_from_content_notes(raw, "user").0.unwrap();
        assert_eq!(plan.subtasks.len(), 1);
        assert_eq!(plan.subtasks[0].id, "A1");
    }

    #[test]
    fn fallback_plan() {
        let p = build_fallback_plan("fix bug");
        assert_eq!(p.subtasks.len(), 1);
        assert!(p.fallback);
    }

    fn sample_subtask(id: &str, worker: &str, agent_type: &str) -> Subtask {
        Subtask {
            id: id.into(),
            worker: worker.into(),
            title: "t".into(),
            instruction: "i".into(),
            expected_output: "o".into(),
            agent_type: agent_type.into(),
        }
    }

    #[test]
    fn collect_workers_splits_two_workers() {
        let subtasks = vec![
            sample_subtask("A1", "A", "build"),
            sample_subtask("B1", "B", "explore"),
        ];
        assert_eq!(
            collect_workers_from_plan(&subtasks),
            vec!["A".to_string(), "B".to_string()]
        );
    }

    /// 评审的「不通过」不能被静默读成「通过」。
    ///
    /// 钉住验收→重试闸门：模型把布尔写成字符串（非常常见）、把结论套进 `{"review":{…}}`、
    /// 或者干脆没给 JSON —— 这三种以前都变成 `accepted: true`，retry 被整条丢弃。
    #[test]
    fn review_never_treats_unclear_output_as_accepted() {
        let stringified = parse_review_content(
            r#"{"accepted":"false","retry":[{"worker":"A","subtaskIds":["A1"],"reason":"测试没过"}]}"#,
        );
        assert!(!stringified.accepted, "字符串 \"false\" 不是通过");
        assert_eq!(stringified.retry.len(), 1, "不通过时 retry 必须留着");
        assert!(!stringified.unusable, "给了 accepted 键就是给了判定");

        let nested = parse_review_content(r#"{"review":{"accepted":false}}"#);
        assert!(!nested.accepted, "嵌套形状也要认");
        assert!(!nested.unusable);

        let zero = parse_review_content(r#"{"accepted":0}"#);
        assert!(!zero.accepted);
        assert!(!zero.unusable, "0 是明确的不通过，不是没给判定");

        // 没有 accepted 键 = 验收模型**没给判定**（空串 / 被截断 / 工具调用当正文吐）：
        // 这种情况要重问，且原始文本不许当「验收说明」交给用户。
        let prose = parse_review_content("我觉得这版还差点意思。");
        assert!(!prose.accepted, "没有 JSON 就不是明确通过");
        assert!(prose.unusable);
        assert!(prose.notes.is_empty(), "乱码/散文不许当验收说明");

        let markup = parse_review_content(
            "<｜｜DSML｜｜ calls> <｜｜DSML｜｜ invoke name=\"host_exec\">{\"command\":\"npm test\"}",
        );
        assert!(markup.unusable, "工具调用标记泄漏 = 没给判定");
        assert!(markup.notes.is_empty());

        let ok = parse_review_content(r#"{"accepted":true,"retry":[]}"#);
        assert!(ok.accepted);
        assert!(!ok.unusable);
    }

    #[test]
    fn worker_job_needs_best_of_n_only_for_build() {
        let plan = Plan {
            plan_summary: "s".into(),
            todos: vec![],
            subtasks: vec![],
            best_of_n: 3,
            fallback: false,
        };
        let build_job = WorkerJobOut {
            worker: "A".into(),
            tasks: vec![sample_subtask("A1", "A", "build")],
            is_retry: false,
            retry_reason: None,
            use_best_of_n: false,
            best_of_n_total: 0,
        };
        let explore_job = WorkerJobOut {
            worker: "B".into(),
            tasks: vec![sample_subtask("B1", "B", "explore")],
            is_retry: false,
            retry_reason: None,
            use_best_of_n: false,
            best_of_n_total: 0,
        };
        assert!(worker_job_needs_best_of_n(&plan, &build_job));
        assert!(!worker_job_needs_best_of_n(&plan, &explore_job));
    }
}
