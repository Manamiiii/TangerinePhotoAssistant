<p align="center">
  <img src="assets/tangerine-photo-assistant.png" width="88" height="88" alt="TangerinePhotoAssistant：橘子与相机光圈图标">
</p>

# TangerinePhotoAssistant

**把一次拍摄，从存储卡整理到相册，再选出想留下的照片。**

一款在本机运行的照片整理与选片工具，支持 JPG/RAW 成组管理、相似照片对比、评分标签和复制校验归档。
适合使用 Windows、习惯拍摄 JPG 或 JPG+RAW，希望在修图前整理一批照片的摄影爱好者。

**本地运行 · 无需账号 · 基础流程无需大模型 · GPL v3**

[安装与启动](docs/INSTALL_WINDOWS.md) · [第一次导入](docs/GETTING_STARTED.md) · [功能边界](#支持范围) · [问题反馈](https://github.com/Manamiiii/TangerinePhotoAssistant/issues/new?template=bug_report.md)

> 当前是个人维护的早期版本，Windows x64 优先；提供未签名 Setup/Portable 构建，尚未公开发布安装包或完成干净机器验收。核心流程有自动化回归，日常使用仍请保留独立备份。

## 用在什么场景

| 拍完之后遇到的事 | 可以怎样处理 |
|---|---|
| 存储卡里有 JPG、RAW、视频和附属文件，想一起保存 | 检查一批文件，新建或选择相册，复制并逐文件校验，保留卡内来源 |
| JPG/RAW 总要分别筛选，一组连拍又很难选 | 同次拍摄作为一个单元管理；左右、上下或单图切换对比，人工拆组、选片和撤销 |
| 选完之后，过一阵又找不到当时的决定 | 保存评分、标签、备注和选片历史，按相册、时间、器材或评价筛选 |
| 只想把选好的照片交给后续修图流程 | 导出 JPG/RAW 副本；按需查看 EXIF、直方图、技术质量提示和摄影统计 |

整理、选片和导出不需要配置模型。可选的本地模型用于提供辅助建议，决定仍由你作出。

## 从一批新照片开始

**检查来源 → 复制校验并入库 → 整理选片 → 确认归档 → 按需导出**

1. 打开 **导入新照片**，选择存储卡中的拍摄目录，点击“检查这批文件”。先核对文件、重复组和跳过清单。
2. 新建“日期 · 主题”相册，或加入已有相册，确认后点击“复制并导入”。系统自动建立待整理批次，无需预建文件夹。
3. 入库完成后点击 **查看相册**，浏览照片、评分和对比；相似识别及其他分析需由你另行启动。
4. 回到导入页或相册，点击 **完成归档**，核对正式目录和文件清单，再输入确认文字。
5. 用筛选和选片结果导出需要的 JPG/RAW 副本，交给你习惯的修图软件。

跨天活动可以按天或场次建立相册。在「照片图库 → 相册 → 新建相册集」勾选已确认的相册，展开后可浏览整组或单个相册。相册集只组织浏览，导入、归档仍在子相册内完成。单批最多 10,000 个文件，JPG 和 RAW 分开计数，可分批追加到同一个相册。

也可以先归档、后选片。**入库完成不等于归档完成**：归档会清理已校验的本批待整理副本，不会清理存储卡。
已有电脑图库的接入方式和失败恢复见 [首次使用指南](docs/GETTING_STARTED.md)。

## 安装与启动

**普通用户**：内测 Setup 按当前用户安装，运行无需 Python 或 Node；当前没有公开下载链接，详见 [安装说明](docs/INSTALL_WINDOWS.md)。

**开发者源码方式**：需要 Git、Python 3.12、Node.js 22.12+（22.x）。首次安装需要联网，基础照片管理可离线运行。

```powershell
git clone https://github.com/Manamiiii/TangerinePhotoAssistant.git
cd TangerinePhotoAssistant
py -3.12 -m venv .venv
.\.venv\Scripts\python.exe -m pip install -c requirements-tested.txt -e .
npm.cmd ci --prefix web
npm.cmd run build --prefix web
```

安装依赖后，还需要生成自己的配置并启动本地服务。**完整命令在 [Windows 安装与启动](docs/INSTALL_WINDOWS.md)**，包括目录选择、首次启动、停止和更新。
不需要管理员权限或激活虚拟环境；普通 wheel 未包含完整网页/器材资源，因此使用仓库内的 `-e .` 安装和前端构建。

安装包已自带 Python、pywebview 和网页资源，无需用户安装开发环境；独立窗口还需要 WebView2 Runtime 和 .NET Framework 4.6.2+，缺失时会明确提示。[运行要求与官方获取方式](docs/WINDOWS_APP.md#安装版运行环境与缺失提示)。现有包用于未签名内测，尚不提供经完整验收的稳定安装包。

## 照片和数据会怎样保存

- **浏览、评分和分析**不修改原片；人工决定保存在工作目录的数据库，缩略图写入独立缓存。
- **确认导入**会复制文件并校验，保留来源；同组出现新增 JPG/RAW/附属文件时整组保留，避免拆散配对。
- **确认归档**会先备份数据库、复制校验、更新索引，最后清理本批对应的待整理副本。
- **导出**生成新文件，不自动写 XMP 或操作 Lightroom 目录。原尺寸 JPG/RAW 可能保留 EXIF/GPS，分享前请核对隐私。

工作目录需要持久保存，不能当缓存删除。人工数据 JSON 只保存部分人工结果，不包含照片或相册定义/成员关系；
请独立备份照片和完整工作目录，不能把归档校验或人工数据 JSON 当作完整备份。

## 支持范围

| 内容 | 当前支持 |
|---|---|
| JPG/JPEG | 图库预览、对比、EXIF、评分标签、参数化修图预览和导出 |
| RAW | 配对、保留和导出。图库缩略图仍需要 JPG，详情与后期工作台可选用 darktable 或 Alcedo Studio 单张显影 |
| 视频及 XMP/LRF 等附属文件 | 随批次复制、校验、相册清单和归档；不提供视频播放、剪辑或分析 |
| ExifTool | 可选；未配置时使用 Pillow 读取基础图片 EXIF，RAW/厂商扩展信息可能缺失 |
| Lightroom | 只读预检和准备清单，不自动导入目录或写 XMP |
| 运行方式 | Windows 优先、可信本机单用户；没有公网/局域网共享和多用户权限系统 |

单批导入最多 10,000 个支持文件。中断任务会保留资料并阻止其他写任务，需恢复来源或存储条件后继续；当前没有自动放弃并清理批次的入口。
报告和备份没有自动按日期清理。macOS/Linux 的部分底层逻辑有测试，不代表桌面体验已经验收。

## 可选 RAW 显影

**后期工作台** 默认显示在侧栏，可在 **应用设置** 中隐藏。只想整理照片或试调 JPG 时，无需安装外部程序。
选择 **仅用 JPG → 详情与 JPG 方案** 即可预览调整、保存参数。Lightroom Classic 单独折叠，展开后才做只读预检，生成准备清单需另行点击。

在本机 `config.toml` 的已有 `[tools]` 段中，将 `darktable_mcp` 设为可信的 `darktable-mcp.exe` 绝对路径，
或将 `alcedo_cli` 设为可信的 `alcedo-cli.exe` 绝对路径。Windows 路径可用 TOML 单引号。两项都可留空，也可同时填写。
保存后正常重启程序。软件需自行安装，助手不下载或捆绑外部软件。darktable 需支持 MCP 的 render 接口，Alcedo 需支持无窗口会话和批量调参。

1. 在工作台按相册、人工星级、保留标记筛选，勾选 **仅 JPG + RAW**。也可直接在单张照片详情中展开 **RAW 显影**。
2. 点击工具名称临时切换。工作台的 **设为本机默认** 会在当前浏览器记住选择，包括仅用 JPG。未设置时优先选中可用的 darktable。默认工具不可用时工作台先显示 JPG。
3. 调整曝光、对比度、高光、阴影、饱和度和锐化后点 **生成预览**。工作台可与 JPG 并排查看，分别生成两款工具的结果后可点 **双引擎对比**，放大后移动指针同步查看局部。预览长边最多 1920 像素，两个工具的曝光基准、参数刻度和有效成像范围可能不同。
4. 临时输出用 **生成全尺寸 JPEG → 下载 JPEG**。切换照片或关闭页面会清除临时结果。工作台另有 **生成并保存版本**，每次在当前工作区的 `Developed` 下新增全尺寸 JPEG 和配套 JSON（含照片名、参数和校验值）。请一起备份，版本不会自动清除。
5. 在 **已保存作品与版本** 中查看或下载成片。原片记录仍匹配且工具可用时，可从 **本张历史** 载入参数继续调整。**全部作品** 也保留旧版本。勾选当前页作品可打包下载 JPEG，每包最多 20 张、256 MB。

仅在点击生成时处理临时副本，使用独立的临时配置和工程，正常结束后清理。不改原片，不写入原片旁的 XMP，不自动入库。
当前不启用外部 AI 降噪或蒙版，与已有 JPG 缩略图方案记录分开。缺少程序、配对不明确或处理失败时不会自动调用另一款工具。

### 精修与批量显影

- **压低高光** 调整所选工具的高光参数。**高光保护** 在显影时预留最多 1 EV（最低曝光 −3 EV），再以近似 sRGB 曲线提回中间调。传感器已完全过曝的细节无法恢复。工作台下方显示当前主图的亮度采样、近黑和近白像素占比，双图时以第一张为准。
- 展开 **高光保护、白平衡与降噪** 可调整相对色温、绿与洋红色调、非 AI 降噪。这些调整在工具输出上完成。裁剪可从四边各去掉 0–45%，生成预览后查看构图。预览和全尺寸成片的像素密度不同，检查降噪效果请以成片为准。
- **保存预设** 会在本机当前浏览器中按工具分别保存参数。套用不改变本张裁剪，也不会触发显影。更新或删除同名预设需要确认。

1. 调好一张后，勾选缩略图或点 **选中本页配对照片**，可跨页选择最多 20 张。点 **套用到所选** 暂存草稿。默认保留各张的裁剪，只有勾选 **套用时同步裁剪** 才会把构图复制给其他照片。
2. 在批次栏点击任一草稿，调整后点 **更新本张草稿**。每张可单独选择工具。草稿仅在当前工作台保留，离开前请先完成保存。
3. 点击 **批量生成并保存** 并确认，保持页面打开。系统只按已套用的草稿逐张生成独立版本。可在本张完成后停止，已保存版本会保留。中断或失败时先核对 **已保存作品与版本**，继续只会处理尚未尝试的草稿。需要重做时，确认结果后移除该项再重新加入。
4. 点击 **打包本批成片 → 下载本批 ZIP**。超过 256 MB 时请在 **全部作品** 中分批下载。清空批次只移除临时列表，保留已保存版本。

## 反馈与参与

欢迎分享“想完成什么、在哪一步遇到困难”，不需要先了解技术实现。
提交 [使用问题](https://github.com/Manamiiii/TangerinePhotoAssistant/issues/new?template=bug_report.md) 时，请附系统、项目版本、步骤和错误信息；可提供经检查的脱敏诊断包。
**不要上传私人照片、GPS、数据库、完整配置或服务控制凭据。**

开发者可查看 [架构](docs/ARCHITECTURE.md)、[路线图](docs/ROADMAP.md)、[命令行参考](docs/CLI.md) 和 [公开发布准备](docs/PUBLIC_RELEASE.md)。
技术栈为 Python/FastAPI/SQLite + React/TypeScript/Vite。回归只使用自动清理的临时目录，不启动真实模型：

```powershell
.\.venv\Scripts\python.exe -m pip install -c requirements-tested.txt -e ".[test]"
.\.venv\Scripts\python.exe -m unittest discover -s tests
.\.venv\Scripts\python.exe -m ruff check src tests scripts
npm.cmd test --prefix web
npm.cmd run build --prefix web
```

## License

Copyright © 2026 Manamiiii.

项目自有代码依据 **GNU General Public License version 3 only**（SPDX：`GPL-3.0-only`）授权，完整条款见 [LICENSE](LICENSE)。
你可以依许可使用、修改和再分发，包括商用；分发受 GPL 约束的版本时，需要保留相关声明并按 GPL 提供对应源码。
不要求将个人自用的修改上传到本仓库，也不承诺任何担保；具体权利与义务以完整许可为准。

应用设置的“版本与更新 → 开源许可”可离线阅读条款。用户自己的照片、数据库和其他私人资料不因使用本工具而变为 GPL 作品。

内置器材照片有独立的开放许可与署名，见 [THIRD_PARTY_ASSETS.md](THIRD_PARTY_ASSETS.md)。第三方依赖也继续适用各自的许可证，本项目不重新授权第三方内容。

## 工程目录地图

| 位置 | 用途 |
|---|---|
| `src/tangerine_photo_assistant/`、`web/src/` | Python 服务、SQLite 与独立窗口，React 网页 |
| `tests/`、`web/src/**/*.test.*` | 隔离的后端、维护脚本和前端回归 |
| `docs/`、`equipment/` | [安装与维护](docs/WINDOWS_APP.md)、[源码启动入口](docs/WINDOWS_LAUNCHER.md)、数据与验收说明，以及随程序交付的公开器材资料 |
| `assets/` | 1024 px 图标 PNG 母图、七尺寸派生 ICO 与第三方许可 |
| `scripts/` | `build_windows_app.ps1` 构建，`windows_app.spec` 冻结程序，`windows_setup.nsi` 配置 Setup，`setup_windows_app.ps1`、`install_windows_app.ps1`、`manage_windows_app.ps1` 维护程序 |
| 仓库根目录 | 兼容已有入口的 VBS 与 CMD 位于原路径，由 `scripts/windows_launcher.ps1` 统一处理配置、端口与工作目录 |
| `runtime/packages/<构建目录>/`（Git 忽略） | 正式身份候选 Setup、Portable、对应源码、散列和本机验收结果。以具体构建提交和 SHA-256 选择候选 |
| 临时目录与日志 | 安装测试 fixture 在系统临时目录生成并按测试身份清理。构建工具缓存位于 `runtime/build-tools/`；新运行日志归入用户应用数据目录 `Logs/`，既有源码 `runtime/launcher/` 保留兼容 |

新装默认程序目录为 `%LOCALAPPDATA%\Tangerine\Apps\TangerinePhotoAssistant`。已有安装优先沿用登记位置；传统目录有有效安装凭据时原位维护。开始菜单、配置和图库身份见 [Windows 安装说明](docs/INSTALL_WINDOWS.md)。

源码桌面入口使用本仓库的 Python 和 `web/dist`，可能复用旧后台。开发交付须独立构建、核对源码/页面/服务身份后安全切换；使用 `scripts/desktop_delivery.py` 记录和只读核对，操作步骤见 [桌面交付流程](docs/WINDOWS_LAUNCHER.md#开发完成后的桌面交付)。脚本不会启动或重启服务，也不会修改照片。

0.1.1 新用户数据集中到 `%LOCALAPPDATA%\Tangerine\Data\TangerinePhotoAssistant`，配置、工作区、缓存、日志与窗口 profile 分开放置。已有配置和图库原位保留，不自动搬迁；冲突停止并提示。[数据目录、兼容例外与回退](docs/WINDOWS_DATA_LAYOUT.md)。
