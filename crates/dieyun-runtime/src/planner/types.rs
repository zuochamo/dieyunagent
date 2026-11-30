use serde::{Deserialize, Serialize};
use serde_json::Value;

/// @contract Node 侧按字段读/写（`types/core-contracts.d.ts` 由它生成，字段漂了 `npm run check:js` 会红）
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Subtask {
    pub id: String,
    pub worker: String,
    pub title: String,
    pub instruction: String,
    pub expected_output: String,
    pub agent_type: String,
}

/// @contract Node 侧按字段读/写（`types/core-contracts.d.ts` 由它生成，字段漂了 `npm run check:js` 会红）
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Plan {
    pub plan_summary: String,
    pub todos: Vec<String>,
    pub subtasks: Vec<Subtask>,
    pub best_of_n: u32,
    #[serde(default)]
    pub fallback: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewResult {
    pub accepted: bool,
    pub retry: Vec<Value>,
    pub notes: String,
    /// 验收模型**没有给出判定**（输出不可解析：空串 / 被截断 / 工具调用标记泄漏）。
    ///
    /// 与「判了未通过」不是一回事：前者是验收步骤本身失败，`accepted=false` 只是
    /// 「拿不到明确的 true 不放行」的兜底，不能被读成「验收说这活没干好」。
    #[serde(default)]
    pub unusable: bool,
}

/// @contract Node 侧按字段读/写（`types/core-contracts.d.ts` 由它生成，字段漂了 `npm run check:js` 会红）
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerResultInput {
    pub id: String,
    pub worker: String,
    #[serde(default)]
    pub subagent_id: Option<String>,
    #[serde(default)]
    pub output: Option<String>,
    #[serde(default)]
    pub error: Option<String>,
}

/// @contract Node 侧按字段读/写（`types/core-contracts.d.ts` 由它生成，字段漂了 `npm run check:js` 会红）
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkerJobOut {
    pub worker: String,
    pub tasks: Vec<Subtask>,
    #[serde(default)]
    pub is_retry: bool,
    #[serde(default)]
    pub retry_reason: Option<String>,
    #[serde(default)]
    pub use_best_of_n: bool,
    #[serde(default)]
    pub best_of_n_total: u32,
}

/// @contract Node 侧按字段读/写（`types/core-contracts.d.ts` 由它生成，字段漂了 `npm run check:js` 会红）
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlannerTraceEntry {
    pub round: u32,
    pub phase: String,
    pub thought: String,
    #[serde(default)]
    pub tools: Vec<Value>,
}

/// @contract Node 侧按字段读/写（`types/core-contracts.d.ts` 由它生成，字段漂了 `npm run check:js` 会红）
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlannerStartParams {
    pub model: String,
    pub sys_content: String,
    pub user_text: String,
    #[serde(default)]
    pub chat_history_block: String,
    #[serde(default)]
    pub has_images: bool,
    #[serde(default)]
    pub has_explore_tools: bool,
    #[serde(default)]
    pub max_worker_retries: u32,
    #[serde(default)]
    pub best_of_n: u32,
    #[serde(default = "default_max_output_tokens")]
    pub max_output_tokens: u32,
    #[serde(default = "default_temperature")]
    pub temperature: f64,
    #[serde(default)]
    pub resume_checkpoint: Option<Value>,
    /// Host passes the model setting `agentToolCallLimit` (per Context tier).
    #[serde(default)]
    pub max_tool_calls: Option<u32>,
    /// Host passes the model setting `agentMaxRounds` (per Context tier)。
    ///
    /// 以前这里烤着两个字面量（explore 24 / worker 96），跨语言各留一份默认值 ——
    /// `agent-limits.js` 的注释里早就写着「改一边就静默分叉」，2026-11-19 真的分叉了：
    /// 宿主把轮次上限调到 500，plan 的执行器仍在 96 轮被拦腰截断。
    /// 现在只由宿主传；`None`/0 表示宿主没给，Node 侧回落到同一份 `agentMaxRounds`。
    #[serde(default)]
    pub max_rounds: Option<u32>,
}

fn default_max_output_tokens() -> u32 {
    8192
}

fn default_temperature() -> f64 {
    0.7
}

/// @contract Node 侧按字段读/写（`types/core-contracts.d.ts` 由它生成，字段漂了 `npm run check:js` 会红）
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlannerContinueInput {
    pub step: String,
    #[serde(default)]
    pub content: Option<String>,
    #[serde(default)]
    pub worker_results: Vec<WorkerResultInput>,
    #[serde(default)]
    pub hit_round_limit: bool,
    #[serde(default)]
    pub partial_content: Option<String>,
    #[serde(default)]
    pub worktree_ctx: Option<Value>,
}
