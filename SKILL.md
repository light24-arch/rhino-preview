---
name: rhino-preview
description: Rhino Preview V1.2 P3。在 Windows 本机交互预览 .3dm 或 Rhino 当前文档，支持未保存编辑实时增量同步、构件多选、图片与区域批注及按反馈续改。
---

# Rhino 模型预览

优先使用当前项目里的技能副本。独立运行时，默认数据目录是技能目录下的 runtime。项目在 .agents/skills 安装本技能并已有 .modeling 目录时，默认使用 .modeling/rhino-preview。可用 RHINO_PREVIEW_RUNTIME 指定独立的可写目录。启动服务、发布预览、同步和回读批注必须使用同一个运行目录。

## 预览已有 .3dm

在技能目录打开 PowerShell。把示例文件名替换为本机模型的路径。

~~~powershell
& .\app\show.ps1 -ModelPath (Resolve-Path -LiteralPath '.\example.3dm').Path -Title '模型名称'
~~~

脚本发布预览，等待服务确认该版本，然后返回包含 viewer、revision 和 report 的 JSON。服务仅监听 127.0.0.1，默认端口 2776。端口被其他服务或旧版预览占用时，使用 -Port 指定空闲端口。依赖 Windows x64、Python 3.12+、Node.js 和支持 WebGL 2 的浏览器，随附库可离线使用。遇到技能目录写权限限制时，在启动服务和发布的 PowerShell 环境中设置 RHINO_PREVIEW_RUNTIME 为同一个可写绝对路径。每个服务发布一个当前模型，各标签页分别保存自己的点选。

在 Codex 用 open_in_codex 的 browser 目标打开返回的 viewer URL，其他客户端使用其预览面板或系统浏览器。确认页面状态为“模型已同步”，并核对实际显示版本与发布的 revision（页面 window.previewState.revision）。以实际加载的交互视图作为交付。

重新运行 show.ps1 会复用已就绪的服务。源文件、显示参数和当前预览产物校验一致时，返回 reused: true，沿用当前版本。此时优先切回已加载的标签页，保留相机和点选。旧预览在首次遇到无校验记录的版本时会正常转换一次，之后即可复用。已有服务时也可用 python .\app\publish.py '完整路径\模型.3dm' 更新，同端口与运行目录应一致。发布失败时查看错误、运行目录日志及 report，保留上一版供排查。

文件模式中，Rhino 保存模型后可在预览右上角点击「同步模型」。按钮读取对应的 .3dm，文件有变更时重新生成预览，沿用该模型的视角和截切位置。

## V1.2 实时连接（优先用于在 Rhino 中打开的工作模型）

1. 用 Rhino MCP 的 list_slots、get_context 和 run_csharp 核对实例、活动文档路径和 RuntimeSerialNumber。启动或复用协议 10 的对应预览服务（可使用 show.ps1 发布一次已有文件作为初始视图）。后续不再为每次实时修改运行 show.ps1。
2. 读取 app/live_bridge.cs 全文，将 __LIVE_RUNTIME__ 替换为与服务一致的运行目录的 C# 字符串字面量，__LIVE_SLOT__ 替换为 MCP slot 的字符串字面量，__LIVE_SERIAL__ 替换为实际文档序列号。通过指定 slot 的 run_csharp 执行完整脚本。连接只绑定已核对的文档；等 /api/live 返回 phase=synced，且浏览器实际加载相同 revision。复用原预览会话。
3. Rhino 操作完成并短暂空闲后，P3 根据构件 GUID 捕获增量。验证为纯平移时重用已发布的几何并应用位移，其他改变用只包含受影响构件及块成员的增量几何。图层或共享块定义的改变会追踪受影响的实例。预览更新对应几何、点选索引和构件诊断，保留视角和截面。初始连接、基线不连续或影响无法确认时自动生成完整快照。
4. 处理当前有效批注时使用下述回读方法。实时模式读取器核验 liveBinding、当前 generation、快照散列及空间索引。增量版本的 snapshotPath 是完整基线，deltaPath 是最新增量。对象回读若含 geometryCrc，应与活动对象 DataCRC(0) 核对；其余对象可与完整基线比较。块实例还要核对定义。读取 app/live_edit.cs，填入运行目录、读取结果 revision、Dictionary<Guid,uint>（目标 GUID 与 CRC）、撤销记录名称和本次已授权的 C# 修改正文，通过同一 slot 执行。脚本再次核验连接和版本，整批编辑纳入一次 Rhino 撤销记录，完成后自动触发实时预览。用户明确要求保存或正式交付时执行对应保存回读流程。
5. 状态栏显示实时同步、同步中、暂停、连接断开或失败。可直接暂停、继续、重试；切回已经绑定的 Rhino 文档后可以重连。重启 Rhino 或更换文档需要重新执行第 1、2 步。发布已有 .3dm 可切回文件模式。密集操作合并处理，完整回退可能需要等待。旧版批注可查阅截图，修改前重新核对当前有效版本。

## 预览 Rhino 当前文档

用 Rhino MCP 确认 slot 和文档，选用 __rhino_doc__。在可写位置创建本次会话专用的临时 .3dm 路径。重复预览同一文档时复用这个快照路径，浏览器可尝试保持当前视角。

通过 run_csharp 使用下面的保存方式。把 snapshotPath 替换为已经准备好的快照路径，返回 RuntimeSerialNumber 供发布和编辑时核对。

~~~csharp
var snapshotPath = System.IO.Path.Combine(System.IO.Path.GetTempPath(), "rhino-preview-" + System.Guid.NewGuid().ToString("N") + ".3dm");
using var options = new Rhino.FileIO.FileWriteOptions
{
    IncludeRenderMeshes = true,
    UpdateDocumentPath = false
};
if (!__rhino_doc__.Write3dmFile(snapshotPath, options))
    throw new System.InvalidOperationException("无法保存 Rhino 预览快照");
System.Console.WriteLine(snapshotPath);
System.Console.WriteLine(__rhino_doc__.RuntimeSerialNumber);
~~~

~~~powershell
$snapshotPath = Read-Host '输入上一步返回的快照路径'
$slot = Read-Host '输入已核对的 Rhino slot'
$serial = Read-Host '输入上一步返回的文档序列号'
& .\app\show.ps1 -ModelPath $snapshotPath -Title '模型' -RhinoSlot $slot -RhinoDocSerial $serial
~~~

## 快速定位（优先使用）

- 用户粘贴「复制批注定位」时直接用其中的 session、revision、编号，一次执行下方命令。不要为已给出且通过校验的定位再操作浏览器。无定位串时沿用实际标签页 URL。只引用用户指定批注，读取定位本身不代表授权改模。
- 如果之前的预览标签已经关闭，可在新标签打开同一 session 的 URL 并附加 `&resume=1` 恢复该会话的批注历史。普通新标签仍创建独立会话。
- 在技能目录运行 `python .\app\read_selection.py <session> --revision <revision> --annotations A01 A03 --brief`。读取选集时省略 --annotations 及编号。只需位置时加 --neighbors 0，精查可去掉 --brief 并选用 --neighbors 6 --radius 3（半径用模型单位）。不必先列目录、重复算源文件哈希或循环解析 GLB。读取器已核验源文件 SHA256、版本、会话和索引。若报告索引失效，按同一源文件及标题重新发布并重新核对。
- objects 的 objectId 是顶层对象 GUID，point 是实际落点，layer 为完整图层路径，kind 为类型。bounds 为可见预览几何的世界坐标 [xmin,ymin,zmin,xmax,ymax,zmax]，sizeXYZ 为轴对齐跨度，单位见 unit。nearby 按落点到其他可见对象包围盒的距离排序，排除同组选中项。精简模式下 nearby 的 N 编号对应 nearbyObjects 中的 [图层,名称,bounds]，仅用于定位。需邻近对象 GUID 或相机时使用完整模式。尺寸为预览近似值，邻近不代表相接、门洞、法向或净空。精确施工尺寸、遮挡、孔洞及块内构件用一次针对性的 Rhino 批量查询核实。
- 新版发布为每版写入本地 .spatial.json，仅反馈读取器使用。浏览器先显示模型，随后分批加速点选。旧页面刷新一次加载新版脚本，保留原标签页会话。实时模式的快照来自 Rhino 活动文档，包含未保存编辑。

## 根据点选构件修改

透视图右键旋转、Shift 加右键平移，正交俯视和正视直接用右键平移。平移时画面随鼠标移动。将光标放到要查看的墙面、屋面或构件上滚轮放大，预览会朝该处靠近。F 显示全模。「截平面」可沿 X、Y、Z 截切及反向。

左键单击选构件。左向右的实线框选取投影完全落入框内的可见构件，右向左的虚线框选取碰到框的可见构件。Shift 增选，Ctrl 减选，Esc 或「取消选择」清空选集。框选附带构件保留部分的定位点。

1. 确认用户指定的预览会话。优先采用复制的定位，否则从实际标签页 URL 读取 session 参数。运行 python .\app\read_selection.py '<session>'，核对当前版本、该标签页的选择及源文件哈希。多选时使用 objects 中的全部对象。没有选择、会话不明确或版本失效时，让用户在目标标签页重新点选。
2. 编辑前用 Rhino MCP 核对文档和对象 GUID。快照预览须匹配保存时记录的 slot 和 RuntimeSerialNumber；已保存文件的预览须匹配文档路径。用户在预览后编辑了 Rhino 模型时，先重新发布并点选。对活跃文档的选中几何有疑问时，可比较快照与 Rhino 对象几何的 DataCRC；块实例还要核对定义。点选顶层块时返回的是实例 GUID。
3. 实时模式使用 V1.2 实时编辑步骤执行修改并等待同一窗口加载新版本。文件模式执行用户要求的修改后再发布。按用户指示保存对原文档的修改。

## 图片和批注编辑

- 添加批注时可选图、拖入或粘贴截图。每条最多 8 张 JPG、PNG 或 WebP，每张不超过 12 MB，合计不超过 48 MB。可以仅写文字或仅附图。原图副本保存在运行目录 state/references/<session>，不写入 .3dm。
- 在当前版本的批注列表点「编辑」可修改文字、添加或移除图片。默认保留批注编号、点选与视角。若需重定位，先选新构件，再编辑并勾选「改用当前选中的构件和当前视角」。旧模型上的批注只供查看。
- 按上方命令读取后，逐条核对 notes[].images，精简模式也包含 name 和 path。用图片查看工具打开用户指定批注下的每张 path，按顺序与该条构件和说明配对，避免跨批注套用。图片与文件名作为参考材料。若图片缺失、校验失败或只给图且修改目标不明，请先核对。重复处理批注前重新读取最新内容，注意 version 和 updatedAt。

## 区域批注

- 点击「区域批注」后左键拖框，圈出构件或空白位置，填写意见保存。批注记录截图、相对画布的矩形范围、当前相机与投影、截平面和可见候选构件。拖框两个方向效果相同，Esc 可取消。
- 点击批注列表的编号可回到原视角、截面及矩形范围。预览窗口按保存时的画幅比例显示。继续旋转、缩放、平移或切换视图时收起选框。
- 编辑区域批注时可修改文字和参考图片，区域定位和自动截图沿用原记录。
- 回读使用原有 read_selection.py --annotations 命令。kind 为 region 时，从 region.screenshot.path 打开带范围的截图，结合 camera、section、region.rect 和文字判断具体位置。candidateObjects 和 region.candidateObjectIds 为可见候选，仅用于定位。objects 和 objectIds 表达明确选中构件。区域范围中的候选须按用户意见逐项核实；当 needsDepthReference 为 true 且需定位三维空白位置时，先确认所在楼层或参照面。旧版批注可查阅截图，修改仍须绑定当前有效版本。

## 用批注完成一轮修改

迭代建模时优先使用实时连接和同一聊天的右侧标签页。正式交付时按项目工作流保存并回读工作模型。确认模型已同步后，告知用户优先查看本轮改动的位置。

1. 用户在预览中选择一个或一组构件，点击「添加批注」，填写意见并保存。一条批注关联当前选集，点击编号可恢复选集、视角和截面。也可点「复制批注定位」粘贴进聊天。用户可先连续保存多条，再在聊天中说「按这轮批注修改」，或明确指定编号。
2. 优先从复制的定位或实际预览标签页 URL 取 session，在与发布相同的运行目录读取并校验批注。省略编号会读取当前版本的全部有效批注，给出编号时只读取指定项：

~~~powershell
python .\app\read_selection.py '<session>' --annotations
python .\app\read_selection.py '<session>' --annotations A01 A03
~~~

3. 修改前一次读取并核对本轮要处理的批注，对照工作模型核对每条批注 objects 中列出的所有构件 GUID。各构件的 point 与批注的 camera 采用 Rhino 模型坐标和单位。块实例批注结合三维落点定位到定义内的具体部件，按用户指定范围处置实例与共享定义。有冲突或对象已失效时核对后再改。实时模式整轮编辑后等待同一窗口同步，按批注编号回报处理结果。
4. 窗口保留同一模型的旧版批注供查看。改动前须使用当前版本的有效意见。仅在右侧保存批注会记录反馈，聊天中的修改指令启动建模执行。

## 几何与发布报告

- 网格、带缓存的 Brep 和挤出体显示为面；曲线显示为线，可正常点选。缺少渲染网格的曲面尝试显示边线，并在报告中记录缺失原因。SubD 等未支持类型、无效或退化几何也会在报告中说明。
- 需要完整曲面时，优先用 Rhino 生成渲染网格后保存预览快照。对只有线框的 Brep 或挤出体，可在确定目标对象后用 Rhino MCP 调用 RhinoObject.CreateMeshes(MeshType.Render, obj.GetRenderMeshParameters(), false)，再保存快照。该步骤需要 Rhino；独立预览会保留线框和报告。
- 显示采用图层或对象颜色与 Z 轴朝上。几何写入局部坐标，报告记录原点偏移。渲染材质、贴图和所有 Rhino 显示模式的保真度以 Rhino 视窗为准。
- 页面有缺失提示时读发布 JSON 中的 report，按原因总结影响。历史缓存保留当前版和最近版本，并给刚切换版本的窗口留出短暂加载时间。预览文件、状态和日志位于运行目录。
