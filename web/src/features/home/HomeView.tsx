import { TaskCard, type Task } from "../../components/TaskCard";
import { formatBytes, formatReviewTime, numberFormat } from "../../formatters";
import type { ArchiveStatus } from "../system/ArchiveView";
import type { SystemCapabilities } from "../system/types";
import type { Statistics } from "../statistics/StatisticsView";
import type { SimilarityGroupsResponse } from "../similarity/types";
import type { LibraryCapturesResponse, LibraryFilters } from "../library/types";
import type { Overview } from "../overview/types";

export function HomeView({ openImport, readErrors = {}, overview, statistics, archive, activeBaseline, library, filters, similarity, task, capabilities, firstRun, openPhotos, openSetup, openAlbums, openAlbum, openBursts, openAnalysis, openStatistics, continueLabel, continueWork, openUnassigned, openMaintenance, openCapture }: {
  openImport?: () => void;
  readErrors?: Record<string, string>;
  overview: Overview | null;
  statistics: Statistics | null;
  archive: ArchiveStatus | null;
  activeBaseline: ArchiveStatus | null;
  library: LibraryCapturesResponse | null;
  filters: LibraryFilters | null;
  similarity: SimilarityGroupsResponse | null;
  task: Task | null;
  capabilities: SystemCapabilities | null;
  firstRun: boolean;
  openPhotos: () => void;
  openSetup: () => void;
  openAlbums: () => void;
  openAlbum: (albumId: number) => void;
  openBursts: () => void;
  openAnalysis: () => void;
  openStatistics: () => void;
  continueLabel: string;
  continueWork: () => void;
  openUnassigned: () => void;
  openMaintenance: () => void;
  openCapture: (captureId: number, context?: number[]) => void;
}) {
  const waiting = (url: string) => readErrors[url] ? "读取失败，请使用上方的重试读取。" : "正在读取…";
  const pendingEvents = overview?.structure.unconfirmed_event_count ?? 0;
  const unassigned = overview?.structure.unassigned_capture_count ?? 0;
  const archiveIssue = archive?.comparison && !archive.comparison.healthy;
  const activeIssue = activeBaseline?.comparison && !activeBaseline.comparison.healthy;
  const pendingSimilarity = similarity?.pending_count ?? 0;
  const pendingLoaded = Boolean(overview && similarity && archive && activeBaseline);
  const reviewQueue = overview?.work_queue;
  const queueNewCount = reviewQueue ? reviewQueue.quality.new_count + reviewQueue.ai.new_count + reviewQueue.integrity.new_count + reviewQueue.task.new_count : 0;
  const queueReappearedCount = reviewQueue ? reviewQueue.quality.reappeared_count + reviewQueue.integrity.reappeared_count + reviewQueue.task.reappeared_count : 0;
  const queuePriority = reviewQueue?.task.open_count ? "先处理后台任务异常" : reviewQueue?.quality.error_count ? "先核对读取失败" : reviewQueue?.integrity.open_count ? "先调查完整性差异" : reviewQueue?.ai.open_count ? "先复核高风险模型结果" : "先复核技术检测";
  const monthRows = statistics?.months ?? [];
  const latestMonth = monthRows[monthRows.length - 1] ?? null;
  const hasPending = pendingEvents > 0 || unassigned > 0 || pendingSimilarity > 0 || Boolean(reviewQueue?.open_count) || Boolean(archiveIssue) || Boolean(activeIssue);
  const recentAlbums = (filters?.albums ?? []).slice(0, 4);
  const topCamera = statistics?.cameras[0];
  const topLens = statistics?.lenses[0];
  return <>
    <section className="panel home-import"><div><h2>导入新照片</h2><p>从存储卡复制、校验、建立相册，再完成正式归档。</p></div><button className="toolbar-button primary" onClick={openImport}>开始导入新照片</button></section>
    <section className="home-metrics">
      <article><span>全部拍摄记录</span><strong>{overview ? numberFormat.format(overview.capture_total) : "—"}</strong><small>{overview ? formatBytes(overview.files.size_bytes) : ""}</small></article>
      <article><span>拍摄相册 · 含历史</span><strong>{overview?.structure.event_count ?? "—"}</strong><small>{overview ? `${pendingEvents} 个名称待确认` : waiting("/api/overview")}</small></article>
      <article><span>最近拍摄月</span><strong>{latestMonth ? numberFormat.format(latestMonth.count) : "—"}</strong><small>{statistics ? latestMonth?.month ?? "暂无拍摄日期" : waiting("/api/statistics")}</small></article>
    </section>
    {overview?.capture_total === 0 && <section className="panel welcome-panel">
      <div><span className="section-kicker">本地图库</span><h3>{firstRun ? "连接你的照片目录" : "图库中还没有照片"}</h3><p>{firstRun ? "先确认照片、工作数据与缓存目录；设置过程不会扫描或修改照片。" : "当前目录已经完成过扫描，可以在照片图库中手动更新索引。"}</p></div>
      <div className="welcome-capabilities"><span><b>图库</b>{capabilities?.library_root ?? "正在读取配置"}</span><span><b>元数据</b>{capabilities?.metadata.message ?? "正在检测"}</span><button className="toolbar-button primary" onClick={firstRun ? openSetup : openPhotos}>{firstRun ? "开始设置" : "打开照片图库"}</button></div>
    </section>}
    <section className="home-dashboard">
      <div className="home-dashboard-column home-dashboard-primary">
        {overview && overview.capture_total > 0 && <section className="home-continue-card"><span className="section-kicker">继续上次工作</span><h3>{continueLabel}</h3><button className="primary-action" onClick={continueWork}><span>继续浏览</span><b>→</b></button></section>}
        <section className="panel recent-photos-panel"><div className="panel-heading"><div><h3>最近照片</h3></div><button className="text-action" onClick={openPhotos}>查看全部</button></div><div className="recent-photo-grid">
        {(library?.items ?? []).slice(0, 8).map((item, _index, recent) => <button key={item.id} onClick={() => openCapture(item.id, recent.map((entry) => entry.id))}><img src={item.thumbnail_url} alt={item.stem} /><span>{item.stem}</span></button>)}
        </div>{!library ? <div className="empty-state" role="status">{waiting("/api/library/captures?limit=8&offset=0&sort=newest")}</div> : !library.items.length && <div className="empty-state">还没有可显示的最近照片。</div>}</section>
        {overview && overview.capture_total > 0 && <section className="panel home-insights"><div className="panel-heading"><div><h3>本月摄影摘要</h3></div><button className="text-action" onClick={openStatistics}>查看完整统计</button></div><div><article><span>最近月份</span><strong>{latestMonth?.month ?? "—"}</strong><small>{latestMonth ? `${numberFormat.format(latestMonth.count)} 张 · 相似组保留 ${latestMonth.user_picks} 张` : statistics ? "暂无数据" : waiting("/api/statistics")}</small></article><article><span>最常用相机</span><strong>{topCamera?.camera_model ?? "—"}</strong><small>{topCamera ? `${numberFormat.format(topCamera.count)} 次拍摄` : statistics ? "暂无器材信息" : waiting("/api/statistics")}</small></article><article><span>最常用镜头</span><strong>{topLens?.lens_model ?? "—"}</strong><small>{topLens ? `${numberFormat.format(topLens.count)} 次拍摄` : statistics ? "暂无镜头信息" : waiting("/api/statistics")}</small></article></div></section>}
      </div>
      <div className="home-dashboard-column home-dashboard-secondary">
        {overview && overview.capture_total > 0 && <section className="panel home-albums-panel"><div className="panel-heading"><div><h3>最近相册</h3></div><button className="text-action" onClick={openAlbums}>管理全部</button></div><div className="home-album-list">{recentAlbums.map((album) => <button key={album.id} onClick={() => openAlbum(album.id)}><span><strong>{album.name}</strong><small>{album.category}</small></span><b>{album.capture_count} 张</b></button>)}</div></section>}
        <section className="panel pending-panel"><div className="panel-heading"><div><h3>待处理</h3></div></div>{!!reviewQueue?.open_count && <div className="pending-overview"><span><b>今日建议 {numberFormat.format(reviewQueue.today_count)} 项</b><small>约 {numberFormat.format(reviewQueue.estimated_minutes)} 分钟 · {queuePriority}</small></span><span><b>总积压 {numberFormat.format(reviewQueue.open_count)}</b><small>未处理新项 {numberFormat.format(queueNewCount)}{queueReappearedCount ? ` · 重新出现 ${numberFormat.format(queueReappearedCount)}` : ""}</small></span></div>}<div className="pending-list">
          {!!reviewQueue?.task_today_count && <button onClick={openMaintenance}><span><strong>{numberFormat.format(reviewQueue.task_today_count)}</strong> 类后台任务异常待处理<small>共 {numberFormat.format(reviewQueue.task.open_count)} 类{reviewQueue.task.reappeared_count ? ` · ${numberFormat.format(reviewQueue.task.reappeared_count)} 类重新出现` : ""} · 相同故障已自动合并</small></span><b>查看恢复</b></button>}
          {!!reviewQueue?.analysis_today_count && <button onClick={openAnalysis}><span><strong>{numberFormat.format(reviewQueue.analysis_today_count)}</strong> 项今日建议复核<small>技术 {numberFormat.format(reviewQueue.quality.open_count)}{reviewQueue.quality.error_count ? `（读取失败 ${numberFormat.format(reviewQueue.quality.error_count)}）` : ""} · 模型 {numberFormat.format(reviewQueue.ai.open_count)}{reviewQueue.oldest_age_days ? ` · 最早已积压 ${reviewQueue.oldest_age_days} 天` : ""}</small></span><b>开始复核</b></button>}
          {!!reviewQueue?.integrity_today_count && <button onClick={openMaintenance}><span><strong>{numberFormat.format(reviewQueue.integrity_today_count)}</strong> 项完整性差异待调查<small>全部积压 {numberFormat.format(reviewQueue.integrity.open_count)} 项 · 检查只读，不自动修复照片</small></span><b>调查差异</b></button>}
          {pendingEvents > 0 && <button onClick={openAlbums}><span><strong>{pendingEvents}</strong> 个相册名称待确认</span><b>整理相册</b></button>}
          {pendingSimilarity > 0 && <button onClick={openBursts}><span><strong>{numberFormat.format(pendingSimilarity)}</strong> 组相似照片待挑选<small>预计约 {formatReviewTime(similarity?.estimated_review_minutes ?? 0)}</small></span><b>继续选片</b></button>}
          {unassigned > 0 && <button onClick={openUnassigned}><span><strong>{unassigned}</strong> 张照片尚未归入相册</span><b>查看照片</b></button>}
          {archiveIssue && !reviewQueue?.integrity.open_count && <button onClick={openMaintenance}><span>历史原片完整性检查存在异常</span><b>查看状态</b></button>}
          {activeIssue && !reviewQueue?.integrity.open_count && <button onClick={openMaintenance}><span>活动图库完整性检查存在异常</span><b>查看状态</b></button>}
          {!hasPending && <div className="empty-state">{pendingLoaded ? "当前没有需要及时处理的项目。" : ["/api/overview", "/api/similarity-groups?limit=1&offset=0&review_filter=all", "/api/archive/status", "/api/active-library/baseline/status"].some((url) => readErrors[url]) ? "待处理状态读取失败，请重试。" : "正在读取待处理状态…"}</div>}
        </div></section>
      </div>
    </section>
    {task && task.status !== "idle" && <section className="home-current-task"><TaskCard task={task} /></section>}
  </>;
}
