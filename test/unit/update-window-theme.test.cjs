'use strict';

/* globals describe, it, expect */

/**
 * 升级窗（`src/update-bootstrap/install-runner-script.js`，PowerShell + WinForms）的三条硬要求：
 * 1. **整窗放大 20%**：480×268 → 576×322，控件位置 / 内容宽度 / 字号 / 进度条宽度都跟着走
 *    （所以断言的是「从 UI_SCALE 算出来的那组数」，不是随手记的像素）；
 * 2. **颜色跟随界面主题**：深色 = 纯黑底，浅色 = 纯白底，主题由宿主传 `theme` 进来；
 * 3. **拼进脚本的路径要能过 PowerShell 的单引号规则**，日志/进度文件不能同路径。
 *
 * 这个脚本没有真实的 Windows 会话也能验：它只是把参数拼成一段 PowerShell 文本。
 * 视觉验证（DrawToBitmap 出图）是另一回事，别把它写进单测。
 */

const { buildInstallRunnerScript } = require('../../src/update-bootstrap/install-runner-script');

const BASE = {
  installerPath: 'C:\\tmp\\setup.exe',
  progressFile: 'C:\\tmp\\dieyun-update-progress.json',
  bootstrapPid: 4242,
  targetExeName: 'dieyunagent.exe',
  targetVersion: '0.1.76',
  fromVersion: '0.1.75'
};

function gen(theme) {
  return buildInstallRunnerScript({ ...BASE, theme });
}

/** 取 `$x = [System.Drawing.Color]::FromArgb(r, g, b)` 的 rgb 串 */
function argbOf(script, varName) {
  const m = script.match(new RegExp(`\\$${varName} = \\[System\\.Drawing\\.Color\\]::FromArgb\\(([^)]*)\\)`));
  return m ? m[1].trim() : null;
}

describe('update window: size', () => {
  it('整窗比基准 480×268 放大 20% = 576×322', () => {
    const script = gen('dark');
    expect(script).toContain('$form.Size = New-Object System.Drawing.Size(576, 322)');
  });

  it('内容宽度与左边距一起放大（432→518 / 24→29），进度条按内容宽度算', () => {
    const script = gen('dark');
    expect(script).toContain('$barMax = 518');
    expect(script).toContain('$headerTitle.Location = New-Object System.Drawing.Point(29, 12)');
    expect(script).toContain('$barBg.Size = New-Object System.Drawing.Size(518, 12)');
    // 进度条宽度不能再写死 432（放大后就会只走到 83% 的样子）
    expect(script).not.toContain('432 * ($p / 100.0)');
    expect(script).toContain('$bar.Width = [int]($barMax * ($p / 100.0))');
  });

  it('控件不越出窗口（最靠下那条提示 + 高度 ≤ 窗口高）', () => {
    const script = gen('dark');
    const loc = script.match(/\$hint\.Location = New-Object System\.Drawing\.Point\((\d+), (\d+)\)/);
    const size = script.match(/\$hint\.Size = New-Object System\.Drawing\.Size\((\d+), (\d+)\)/);
    expect(loc && size).toBeTruthy();
    const bottom = Number(loc[2]) + Number(size[2]);
    const formH = Number(script.match(/\$form\.Size = New-Object System\.Drawing\.Size\(\d+, (\d+)\)/)[1]);
    expect(bottom).toBeLessThan(formH);
  });
});

describe('update window: theme colors', () => {
  it('深色主题 = 纯黑底', () => {
    const script = gen('dark');
    expect(argbOf(script, 'bg')).toBe('0, 0, 0');
    expect(script).toContain('$form.BackColor = $bg');
    expect(script).toContain('$header.BackColor = $bg');
  });

  it('浅色主题 = 纯白底', () => {
    const script = gen('light');
    expect(argbOf(script, 'bg')).toBe('255, 255, 255');
    expect(script).toContain('$form.BackColor = $bg');
  });

  it('两套主题的正文/次要文字色不同（白底黑底各自可读），失败色也分开', () => {
    const dark = gen('dark');
    const light = gen('light');
    expect(argbOf(dark, 'textMain')).not.toBe(argbOf(light, 'textMain'));
    expect(argbOf(dark, 'danger')).not.toBe(argbOf(light, 'danger'));
    // 失败态不再写死一个只适合深色的红
    expect(dark).not.toContain('FromArgb(229, 115, 115)');
    expect(dark).toContain('$title.ForeColor = $danger');
    expect(light).toContain('$title.ForeColor = $danger');
  });

  it('没传主题时按深色（历史视觉），不会拼出 undefined', () => {
    const script = buildInstallRunnerScript(BASE);
    expect(script).not.toContain('undefined');
    expect(argbOf(script, 'bg')).toBe('0, 0, 0');
  });
});

describe('update window: 1px 描边', () => {
  it('两套主题各有一条描边色（浅色在白底上能看出边界）', () => {
    expect(argbOf(gen('light'), 'border')).toBe('200, 200, 200');
    expect(argbOf(gen('dark'), 'border')).toBe('20, 20, 20');
  });

  it('边框是四条 1px 面板，顶栏缩进 1px 免得把它盖掉', () => {
    const script = gen('light');
    expect(script).toContain(
      '$edgeSpecs = @(@(0, 0, 576, 1), @(0, 321, 576, 1), @(0, 1, 1, 320), @(575, 1, 1, 320))'
    );
    expect(script).toContain('$edge.BackColor = $border');
    // 顶栏原来是 (0,0)+整宽：那样会盖掉上边框
    expect(script).toContain('$header.Location = New-Object System.Drawing.Point(1, 1)');
    expect(script).toContain('$header.Size = New-Object System.Drawing.Size(574, 48)');
  });
});

describe('update window: 拼进脚本的路径', () => {
  // 用户名带单引号在 Windows 上是合法的（`C:\Users\O'Brien\…`）。PowerShell 单引号串里
  // 转义方式是「写两遍」；漏了就整段脚本语法错，升级窗直接不出现 —— 用户只看到「没反应」。
  it('安装包路径里的单引号按 PowerShell 规则写两遍', () => {
    const script = buildInstallRunnerScript({
      ...BASE,
      installerPath: "C:\\Users\\O'Brien\\dieyunagent-Setup-0.1.90.exe"
    });
    expect(script).toContain("$Installer = 'C:\\Users\\O''Brien\\dieyunagent-Setup-0.1.90.exe'");
  });

  it('日志文件和进度文件同目录但不同名（同路径会让日志写进进度 JSON 里）', () => {
    const script = buildInstallRunnerScript({ ...BASE, progressFile: 'C:\\tmp\\whatever.json' });
    expect(script).toContain("$ProgressFile = 'C:\\tmp\\whatever.json'");
    expect(script).toContain("$LogFile = 'C:\\tmp\\dieyun-install-runner.log'");
  });
});
