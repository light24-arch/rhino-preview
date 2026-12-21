# Rhino Preview V1.2 P3

在本机查看 Rhino 模型，点选构件或圈出区域，再把批注定位交给 Codex。实时模式可以预览 Rhino 活动文档里的未保存修改。P3 对移动、增删和形状变化执行增量更新，无法确认变化范围时回到完整快照。此版本使用预览协议 10。

## 开始使用

需要 Windows x64、64 位 Python 3.12 或更高版本、Node.js 和支持 WebGL 2 的浏览器。请让 PowerShell 能够找到 `python` 和 `node`。核心依赖和许可证随包提供，NumPy 为可选加速依赖。

将整个 `rhino-preview` 文件夹放入项目的 `.agents/skills/`，或直接在本目录打开 PowerShell。以下命令会提示输入自己的模型路径。

~~~powershell
$model = Read-Host '输入 .3dm 文件的完整路径'
& .\app\show.ps1 -ModelPath $model -Title 'Rhino Preview'
~~~

打开输出中 `viewer` 指定的本机地址。服务仅监听 `127.0.0.1`，默认端口为 2776。端口已占用时，可在启动命令后加 `-Port 2777` 指定其他空闲端口。

## 实时模式与批注

- 已保存的 .3dm 可以独立预览。实时连接需要已运行的 Rhino 和可用的 Rhino MCP。由 Codex 按 [SKILL.md](SKILL.md) 核对实例与文档，绑定后等待页面显示「实时同步」。
- 右键旋转，Shift 加右键平移，滚轮缩放，F 显示全模。可用截平面查看内部。
- 用「选构件」点选对象，或用「区域批注」拖框。保存意见后，点「复制批注定位」，粘贴到聊天中，明确要检查或修改的范围。
- 预览和保存是两个步骤。正式保存前另行确认文件、修改范围和备份。预览缺少渲染数据时，请核对发布报告和 Rhino 原文档。

## 本机数据

运行目录会包含模型预览、快照、日志和批注附件。可以设置环境变量 `RHINO_PREVIEW_RUNTIME` 指向发布目录外的可写位置。服务、实时连接和批注回读应使用同一目录。不要把运行目录加入版本控制。

第三方组件与许可条款见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
