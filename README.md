# TSNotes Capture

本地视频笔记扩展。普通视频网页可用 Chrome 原生侧栏或悬浮窗口，一个视频对应一份草稿。

## 构建与加载

使用 Node.js 26 或兼容版本。依次运行以下命令。最后一条在 macOS 当前账户下安装和注册本地通信程序，供 Tabbit 和 Ego 使用。需要 Python 3。

```sh
npm ci
npm run check
npm test
python3 -B -m unittest discover -s native
npm run build
python3 -B native/register.py dist
```

在两个浏览器的扩展管理页加载项目里的 `dist/`。如果该路径已加载，点原扩展的「重新加载」。保留 `dist/` 的绝对路径，以维持未打包扩展的 ID。在普通视频标签页点击 TSNotes Capture 图标，打开侧栏后选择「设置共享资料库」。

共用同一库时，在两个浏览器选择同一目录。日常可通过「⋯ → 共享资料库 → 选择文件夹…」更换目录。确认后先保存当前笔记，再释放编辑权和打开新目录。已有笔记保存在原目录里。一个浏览器持有编辑权时，另一个浏览器可以查看内容。可在原侧栏关闭后接手，也可用「保存并释放编辑权」交接。

点击侧栏的「切为浮窗」可把编辑权交给当前网页的浮窗。拖动浮窗标题移动，拖动右下角缩放。「收起」后仍可展开。「切回侧栏」恢复在侧栏编辑。「关闭」结束当前浮窗。两个界面的编辑器、截图、草稿和导出格式相同。另一个编辑器正在写入时，界面以只读方式显示，并提供「在此编辑」。切换前会保存，已有草稿版本与交接状态一致时恢复选区、折叠、滚动和撤销。

用侧栏或浮窗记录列表、插入时间戳和截图。点击时间戳控制该视频。草稿索引支持搜索、编辑、打开原视频、导出和删除。普通 ZIP 包含相对图片路径。TSNotes 格式 ZIP 生成正式时间戳链接和 Obsidian 图片引用，需要手动导入及检查附件路径。

正式版将 Markdown、元数据及 WebP 附件保存到所选共享资料库。重装扩展或更换浏览器后，重新选择同一目录可继续使用资料。升级不会主动清除旧版 IndexedDB。删除草稿也会删除它的附件。请用测试笔记验收删除和未引用图片清理。

## 输入与截图

Enter 创建同级列表项，⌘ Enter 同时采样时间戳，Shift Enter 在同一项内换行。Tab 和 Shift Tab 移动列表项及子树。截图放在所属列表项，时间戳显示于图注。空稿截图建立顶层列表项。有子内容的条目用箭头代替圆点。单击箭头或按 ⌘ Option L 切换当前项，折叠菜单支持批量操作。点击图片可选中整块图注，按 Backspace 删除。粘贴普通图片保留图片与图注结构，并且没有视频时间戳。

当前版本直接从顶层网页的 HTML 视频取帧。跨域图片污染、受保护视频、播放器未就绪或视频身份无法确定时捕获失败。尚未接入可见页裁剪、跨域 frame、手动视频身份匹配。百度、B 站、YouTube 识别规则仍需实际浏览器验收。

## Keyboard Maestro

0.3.4 支持在 Tabbit 和 Ego 中用 Keyboard Maestro 采集时间戳及截图。扩展仓库提供 AppleScript 模板，宏的触发词、应用条件和其他动作由用户在 Keyboard Maestro 中维护。

### 手动更新两个宏

在对应的「执行 AppleScript」动作里，把下面的模板粘贴到现有脚本的**最前面**。模板在 Tabbit 或 Ego 中调用本机程序并返回结果。其他应用继续执行下方原脚本。

| 宏 | 要更新的动作 | 模板 |
|---|---|---|
| **2.2 TSNotes**（`sjc-`） | 第 5 个动作的浏览器分支内，名为 **TSNotes Capture** 的 AppleScript（动作 ID `97336947`） | [时间戳脚本](examples/keyboard-maestro-timestamp.applescript) |
| **2.1 Screenshot copy**（`jt-`） | 第 5 个 If 动作的 **Else** 分支内的第一个 AppleScript（动作 ID `97337137`） | [截图脚本](examples/keyboard-maestro-screenshot.applescript) |

时间戳宏还要检查第 5 个动作的应用名称匹配。保留原有名称，在匹配列表中包含 `Ego`、`ego lite` 和 `ego (lite)`。当前规则可改成 `(?i)^(Google Chrome|Chrome|Arc|Tabby|Notion|Tabbit|Ego|ego lite|ego \(lite\))$`。截图宏保留当前宏组及 Obsidian、Notion 分支。

使用前重载 0.3.5 扩展并选好共享资料库。从 0.3.5 开始，有共享资料库且已授权的视频网站默认启用 KM。可在各浏览器侧栏的「锁形图标 → KM 采集设置」授权新站点或停用采集。安装本机程序的命令见上文。关闭侧栏和浮窗后，采集会追加到当前视频的笔记末尾，首次记录会创建笔记。用测试视频检查时间戳和截图各生成一次，并确认图片可重新打开。

如果 KM 提示采集尚未建立连接，请在**正在播放视频的那个浏览器**打开「KM 采集设置」，核对目标域名旁显示「停用 KM」。已授予视频回放访问权限的站点可直接采集，除非你在 KM 采集设置里停用。采集时可以关闭侧栏。

当前模板保存成功时保持安静，失败仍由 KM 提示。若宏贴过旧模板，在自己的 AppleScript 动作中删除 `display notification captureReceipt with title "TSNotes Capture"` 一行即可。若动作配置为显示脚本结果，将结果设为忽略。

[旧版网页事件脚本](examples/keyboard-maestro.applescript)适用于旧采集流程。

## 源码来源

`src/tsnotes-url.ts` 和 `src/time-format.ts` 源自同级 TSNotes 的同名模块。导入路径已适配 Node.js 测试。图注使用 Live Image Editor Peng 已有的 `live-image-figure:v1` 格式。