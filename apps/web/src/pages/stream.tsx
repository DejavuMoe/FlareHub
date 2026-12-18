import { Badge } from '@cloudflare/kumo/components/badge';
import { Button } from '@cloudflare/kumo/components/button';
import { Input, InputArea } from '@cloudflare/kumo/components/input';
import { Switch } from '@cloudflare/kumo/components/switch';
import { Table } from '@cloudflare/kumo/components/table';
import { Tabs } from '@cloudflare/kumo/components/tabs';
import {
  BroadcastIcon, FilmStripIcon, KeyIcon, LinkSimpleIcon, LockSimpleIcon, MagnifyingGlassIcon, PencilSimpleIcon, PlayIcon, PlusIcon, StampIcon, TrashIcon,
  UploadSimpleIcon, VideoCameraIcon, WebhooksLogoIcon,
} from '@phosphor-icons/react';
import {
  CreateLiveInputSchema, CreateWatermarkSchema, SetStreamWebhookSchema, STREAM_DIRECT_UPLOAD_MAX_BYTES, STREAM_RECORDING_MODES, STREAM_WATERMARK_MAX_BYTES,
  STREAM_WATERMARK_POSITIONS, StreamCopySchema, UpdateStreamVideoSchema, type StreamRecordingMode, type StreamState, type StreamWatermarkPosition,
} from '@flarehub/shared';
import { type InfiniteData, useInfiniteQuery, useMutation, useQuery } from '@tanstack/react-query';
import { getRouteApi } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useCan } from '../components/access';
import { DataTable, LoadMore, tableColumns } from '../components/data-table';
import { DetailList, EmptyState, ListItem, RowActions, SearchField, SkeletonBlock, SplitView, TypedConfirm } from '../components/layout';
import { AllowanceTile, CopyRow, FileDrop, HiddenSecret, OnceDialog, UploadMeter } from '../components/media-ui';
import { AccountPage, IsoDate } from '../components/platform-ui';
import { ProductUnavailable } from '../components/product-unavailable';
import { useDebounced } from '../components/storage-ui';
import { ErrorNotice, FormActions, Modal, Select } from '../components/ui';
import { Panel, Segmented, formatBytes } from '../components/workbench-ui';
import { queryClient } from '../lib/api';
import type { UploadProgress } from '../lib/api-images';
import {
  type StreamLiveInput, type StreamLiveInputKeys, type StreamLiveInputSummary, type StreamVideo, type StreamVideosPage, type StreamWatermark, type StreamWebhook,
  streamApi, streamKeys,
} from '../lib/api-stream';
import { useFormCheck } from '../lib/form-check';
import { optimistic } from '../lib/optimistic';
import { notify } from '../lib/toast';
import { deleteWithUndo } from '../lib/undo';

const route = getRouteApi('/_app/stream');
const WRITE = 'platform:write' as const;
const VIEWS = ['videos', 'live', 'keys', 'watermarks', 'webhook'] as const;
type View = (typeof VIEWS)[number];
type Pages = InfiniteData<StreamVideosPage>;

/** States in which Stream is still working on a video: the list polls until they settle. */
const PROCESSING: ReadonlySet<StreamState> = new Set(['pendingupload', 'downloading', 'queued', 'inprogress']);

const useOverview = (accountId: string) => useQuery({ queryKey: streamKeys.overview(accountId), queryFn: ({ signal }) => streamApi.overview(accountId, signal) });
const mapVideos = (data: Pages, change: (video: StreamVideo) => StreamVideo | null): Pages => ({
  ...data, pages: data.pages.map((page) => ({ ...page, videos: page.videos.map(change).filter((video): video is StreamVideo => video !== null) })),
});
const refreshVideos = (accountId: string) => Promise.all([
  queryClient.invalidateQueries({ queryKey: streamKeys.allVideos(accountId) }),
  queryClient.invalidateQueries({ queryKey: streamKeys.overview(accountId), exact: true }),
]);
const lines = (text: string) => text.split(/[\s,]+/).map((line) => line.trim()).filter(Boolean);

function useDuration() {
  const { i18n } = useTranslation();
  return (seconds: number | null) => {
    if (seconds === null || seconds < 0) return '—';
    const whole = Math.round(seconds);
    const h = Math.floor(whole / 3600);
    const m = Math.floor((whole % 3600) / 60);
    const s = String(whole % 60).padStart(2, '0');
    const n = new Intl.NumberFormat(i18n.resolvedLanguage);
    return h ? `${n.format(h)}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
  };
}

function StateBadge({ video }: { video: StreamVideo }) {
  const { t } = useTranslation();
  if (video.state === 'ready') return <Badge variant="success">{t('st_state_ready')}</Badge>;
  if (video.state === 'error') return <Badge variant="error">{t('st_state_error')}</Badge>;
  if (video.state === 'inprogress') {
    return <Badge variant="info">{video.pctComplete !== null ? t('st_encodingPct', { pct: Math.round(video.pctComplete) }) : t('st_state_inprogress')}</Badge>;
  }
  return <Badge variant="neutral">{t('st_state_' + video.state)}</Badge>;
}

// =======================================================================================
// Upload
// =======================================================================================

function UploadDialog({ accountId, onClose, onUploaded }: { accountId: string; onClose: () => void; onUploaded: (uid: string) => void }) {
  const { t } = useTranslation();
  const [source, setSource] = useState<'file' | 'url'>('file');
  const [file, setFile] = useState<File | null>(null);
  const [url, setUrl] = useState('');
  const [name, setName] = useState('');
  const [signed, setSigned] = useState(false);
  const [progress, setProgress] = useState<UploadProgress | null>(null);
  const abort = useRef<AbortController | null>(null);
  const chosen = (next: File | null) => {
    setFile(next);
    if (next && !name.trim()) setName(next.name.replace(/\.[^.]+$/, ''));
  };

  const upload = useMutation({
    mutationFn: async () => {
      const title = name.trim() || undefined;
      if (source === 'url') return (await streamApi.copy(accountId, { url, name: title, requireSignedURLs: signed })).video.uid;
      abort.current = new AbortController();
      const target = await streamApi.directUpload(accountId, { name: title, requireSignedURLs: signed });
      setProgress({ loaded: 0, total: file!.size });
      await streamApi.sendFile(target.uploadUrl, file!, abort.current.signal, setProgress);
      return target.uid;
    },
    onSuccess: async (uid) => {
      notify.success(source === 'url' ? t('st_copyStarted') : t('st_uploaded'), t('st_processingHint'));
      onUploaded(uid);
      await refreshVideos(accountId);
    },
    onSettled: () => { abort.current = null; setProgress(null); },
  });
  const check = useFormCheck(StreamCopySchema, { url, name: name.trim() || undefined, requireSignedURLs: signed }, upload.error, { fields: ['url', 'name'] });
  const cancelled = upload.error instanceof DOMException && upload.error.name === 'AbortError';
  const tooBig = Boolean(file && file.size > STREAM_DIRECT_UPLOAD_MAX_BYTES);
  const submit = source === 'url' ? check.submit(() => upload.mutate()) : (event: { preventDefault: () => void }) => {
    event.preventDefault();
    if (file && !tooBig) upload.mutate();
  };

  return <Modal title={t('st_upload')} description={t('st_uploadHint')} onClose={onClose} busy={upload.isPending} dirty={Boolean(file || url.trim())}>
    <form className="grid gap-4" noValidate onSubmit={submit}>
      <Segmented label={t('st_source')} size="base" fullWidth value={source} onChange={setSource} disabled={upload.isPending}
        options={[{ value: 'file', label: t('st_fromFile') }, { value: 'url', label: t('st_fromUrl') }]} />
      {source === 'file'
        ? <FileDrop label={t('st_file')} accept="video/*" file={file} onFile={chosen} maxBytes={STREAM_DIRECT_UPLOAD_MAX_BYTES} disabled={upload.isPending}
          hint={t('st_fileHint', { limit: '200 MiB' })} />
        : <Input label={t('st_url')} value={url} autoFocus placeholder="https://example.com/video.mp4" description={t('st_urlHint')}
          onChange={(event) => setUrl(event.target.value)} {...check.field('url')} />}
      <Input label={t('st_videoName')} value={name} autoComplete="off" placeholder={t('st_videoNamePlaceholder')} disabled={upload.isPending}
        onChange={(event) => setName(event.target.value)} {...(source === 'url' ? check.field('name') : {})} />
      <div className="grid gap-1">
        <Switch size="sm" label={t('st_requireSigned')} checked={signed} onCheckedChange={setSigned} disabled={upload.isPending} />
        <p className="text-xs text-kumo-subtle">{t('st_requireSignedHint')}</p>
      </div>
      {progress && <UploadMeter progress={progress} label={t('st_uploading')} />}
      {!cancelled && <ErrorNotice error={upload.error} fields={source === 'url' ? check.shownAt : undefined} />}
      <div className="flex justify-end gap-2">
        {upload.isPending && source === 'file'
          ? <Button onClick={() => abort.current?.abort()}>{t('st_cancelUpload')}</Button>
          : <Button onClick={onClose}>{t('cancel')}</Button>}
        <Button type="submit" variant="primary" icon={UploadSimpleIcon} loading={upload.isPending} disabled={source === 'file' && (!file || tooBig)}>
          {source === 'url' ? t('st_copyAction') : t('st_uploadAction')}
        </Button>
      </div>
    </form>
  </Modal>;
}

// =======================================================================================
// Videos
// =======================================================================================

function Thumb({ video, className }: { video: StreamVideo; className: string }) {
  const [failed, setFailed] = useState(false);
  if (!video.thumbnail || failed) {
    return <span className={'flex items-center justify-center bg-kumo-tint text-kumo-subtle ' + className}><FilmStripIcon size={20} aria-hidden /></span>;
  }
  return <img src={video.thumbnail} alt="" loading="lazy" decoding="async" onError={() => setFailed(true)} className={'bg-kumo-tint object-cover ' + className} />;
}

/** The thumbnail until someone presses play: the player is only loaded then. */
function Player({ video }: { video: StreamVideo }) {
  const { t } = useTranslation();
  const [playing, setPlaying] = useState(false);
  if (playing && video.iframe) {
    return <iframe src={video.iframe} title={video.name ?? video.uid} className="aspect-video w-full rounded-lg border-0 bg-black"
      allow="accelerometer; gyroscope; autoplay; encrypted-media; picture-in-picture" allowFullScreen />;
  }
  const playable = video.readyToStream && Boolean(video.iframe);
  return <div className="relative overflow-hidden rounded-lg">
    <Thumb video={video} className="aspect-video w-full" />
    <div className="absolute inset-0 flex items-center justify-center">
      {playable
        ? <Button variant="primary" icon={PlayIcon} onClick={() => setPlaying(true)}>{t('st_play')}</Button>
        : <span className="rounded-lg bg-kumo-base/90 px-3 py-1.5 text-sm">
          {video.state === 'error' ? t('st_cannotPlay') : t('st_notReady')}
        </span>}
    </div>
  </div>;
}

function EditVideoDialog({ accountId, video, onClose }: { accountId: string; video: StreamVideo; onClose: () => void }) {
  const { t } = useTranslation();
  const [name, setName] = useState(video.name ?? '');
  const [origins, setOrigins] = useState(video.allowedOrigins.join('\n'));
  const values = { name: name.trim(), allowedOrigins: lines(origins) };
  const changed = values.name !== (video.name ?? '') || values.allowedOrigins.join('\n') !== video.allowedOrigins.join('\n');
  const save = useMutation({
    mutationFn: () => streamApi.updateVideo(accountId, video.uid, values),
    onSuccess: async () => {
      notify.success(t('saved'), values.name || video.uid);
      onClose();
      await queryClient.invalidateQueries({ queryKey: streamKeys.allVideos(accountId) });
    },
  });
  const check = useFormCheck(UpdateStreamVideoSchema, values, save.error, { fields: ['name', 'allowedOrigins'] });
  return <Modal title={t('st_editVideo')} onClose={onClose} busy={save.isPending} dirty={changed}>
    <form className="grid gap-4" noValidate onSubmit={check.submit(() => (changed ? save.mutate() : onClose()))}>
      <Input label={t('st_videoName')} value={name} autoFocus autoComplete="off" onChange={(event) => setName(event.target.value)} {...check.field('name')} />
      <InputArea label={t('st_allowedOrigins')} className="fh-mono text-xs leading-5" rows={4} spellCheck={false} value={origins} placeholder={'example.com\n*.example.com'}
        description={t('st_allowedOriginsHint')} onChange={(event) => setOrigins(event.target.value)} {...check.field('allowedOrigins')} />
      <ErrorNotice error={save.error} fields={check.shownAt} />
      <FormActions submit={t('save')} onClose={onClose} busy={save.isPending} />
    </form>
  </Modal>;
}

function VideoDetail({ accountId, q, video, canWrite, onDelete }: { accountId: string; q: string; video: StreamVideo; canWrite: boolean; onDelete: () => void }) {
  const { t, i18n } = useTranslation();
  const duration = useDuration();
  const [editing, setEditing] = useState(false);
  const toggle = useMutation(optimistic(streamKeys.videos(accountId, q), (data: Pages, v: { signed: boolean }) =>
    mapVideos(data, (item) => (item.uid === video.uid ? { ...item, requireSignedURLs: v.signed } : item)), {
    mutationFn: (v) => streamApi.updateVideo(accountId, video.uid, { requireSignedURLs: v.signed }),
    onSuccess: (_, v) => notify.success(v.signed ? t('st_signedOn') : t('st_signedOff'), video.name ?? video.uid),
  }));
  return <>
    <Panel title={<span className="flex min-w-0 items-center gap-2"><span className="truncate">{video.name || video.uid}</span><StateBadge video={video} /></span>}
      actions={canWrite && <RowActions actions={[
        { label: t('st_editVideo'), icon: PencilSimpleIcon, onSelect: () => setEditing(true) },
        { label: t('st_deleteVideo'), icon: TrashIcon, danger: true, separated: true, onSelect: onDelete },
      ]} />}>
      <div className="grid gap-4 p-4">
        <Player key={video.uid} video={video} />
        {video.state === 'error' && video.errorReason && <p className="rounded-lg bg-kumo-danger-tint px-3 py-2 text-sm">{t('st_errorReason', { reason: video.errorReason })}</p>}
        <div className="grid gap-1">
          <Switch size="sm" label={t('st_requireSigned')} checked={video.requireSignedURLs} disabled={!canWrite || toggle.isPending}
            onCheckedChange={(on) => toggle.mutate({ signed: on })} />
          <p className="text-xs text-kumo-subtle">{video.requireSignedURLs ? t('st_signedOnHint') : t('st_requireSignedHint')}</p>
        </div>
        <DetailList items={[
          [t('st_uid'), <code className="font-mono text-xs">{video.uid}</code>],
          [t('st_duration'), <span className="tabular-nums">{duration(video.duration)}</span>],
          video.size !== null && [t('st_size'), <span className="tabular-nums">{formatBytes(video.size, i18n.resolvedLanguage)}</span>],
          video.width !== null && video.height !== null && [t('st_dimensions'), <span className="tabular-nums">{video.width} × {video.height}</span>],
          [t('st_created'), <IsoDate value={video.created} />],
          [t('st_allowedOrigins'), video.allowedOrigins.length ? <span className="font-mono text-xs">{video.allowedOrigins.join(', ')}</span> : t('st_anyOrigin')],
          Boolean(video.liveInput) && [t('st_fromLiveInput'), <code className="font-mono text-xs">{video.liveInput}</code>],
        ]} />
      </div>
      {(video.hls || video.dash || video.preview) && <div className="grid gap-3 border-t border-kumo-hairline p-4">
        <h3 className="text-sm font-medium">{t('st_playback')}</h3>
        {video.requireSignedURLs && <p className="text-xs text-kumo-subtle">{t('st_playbackSigned')}</p>}
        {video.hls && <CopyRow label="HLS" value={video.hls} />}
        {video.dash && <CopyRow label="DASH" value={video.dash} />}
        {video.preview && <CopyRow label={t('st_watchPage')} value={video.preview} />}
      </div>}
    </Panel>
    {editing && canWrite && <EditVideoDialog accountId={accountId} video={video} onClose={() => setEditing(false)} />}
  </>;
}

function VideosTab({ accountId, canWrite, onUpload }: { accountId: string; canWrite: boolean; onUpload: () => void }) {
  const { t, i18n } = useTranslation();
  const duration = useDuration();
  const search = route.useSearch();
  const navigate = route.useNavigate();
  const [text, setText] = useState(search.q ?? '');
  const q = useDebounced(text.trim(), 300);
  useEffect(() => {
    void navigate({ search: (prev) => ({ ...prev, q: q || undefined }), replace: true });
  }, [q, navigate]);
  const list = useInfiniteQuery({
    queryKey: streamKeys.videos(accountId, q),
    queryFn: ({ pageParam, signal }) => streamApi.videos(accountId, q, pageParam, signal),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.cursor ?? undefined,
    // Poll while Stream is still working on something, so progress and the final state appear on their own.
    refetchInterval: (query) => (query.state.data?.pages.some((page) => page.videos.some((video) => PROCESSING.has(video.state))) ? 5000 : false),
  });
  const videos = list.data?.pages.flatMap((page) => page.videos) ?? [];
  const total = list.data?.pages[0]?.total ?? null;
  const selected = videos.find((video) => video.uid === search.item) ?? videos[0];
  const select = (uid: string | undefined) => void navigate({ search: (prev) => ({ ...prev, item: uid }), replace: true });

  const remove = (video: StreamVideo) => {
    select(videos.find((candidate) => candidate.uid !== video.uid)?.uid);
    deleteWithUndo<Pages>({
      queryKey: streamKeys.videos(accountId, q),
      hide: (data) => mapVideos(data, (item) => (item.uid === video.uid ? null : item)),
      message: t('ux_deleted', { name: video.name || video.uid }),
      commit: () => streamApi.removeVideo(accountId, video.uid),
      invalidate: [streamKeys.overview(accountId)],
    });
  };

  if (list.isError) return <ErrorNotice error={list.error} retry={() => void list.refetch()} />;
  if (list.isSuccess && !videos.length && !q) {
    return <div className="panel"><EmptyState primary icon={FilmStripIcon} title={t('st_none')} description={t('st_noneHint')}
      action={canWrite && <Button variant="primary" icon={UploadSimpleIcon} onClick={onUpload}>{t('st_upload')}</Button>} /></div>;
  }
  const count = new Intl.NumberFormat(i18n.resolvedLanguage);
  return <SplitView listWidth="24rem" list={<section className="panel overflow-clip">
    <div className="border-b border-kumo-hairline px-3 py-2">
      <SearchField value={text} onChange={setText} placeholder={t('st_search')} className="w-full" />
    </div>
    {list.isPending
      ? <div className="grid gap-2 p-3">{[0, 1, 2, 3].map((n) => <SkeletonBlock key={n} className="h-14 rounded-lg" />)}</div>
      : !videos.length
        ? <EmptyState compact icon={MagnifyingGlassIcon} title={t('st_noMatch')} description={t('st_noMatchHint')} />
        : <ul aria-label={t('st_videos')} className="divide-y divide-kumo-hairline">
          {videos.map((video) => <li key={video.uid}>
            <button type="button" onClick={() => select(video.uid)} aria-current={video.uid === selected?.uid || undefined}
              className={'flex w-full cursor-pointer items-center gap-3 px-3 py-2 text-left transition-colors hover:bg-kumo-tint focus-visible:bg-kumo-tint focus-visible:outline-none '
                + (video.uid === selected?.uid ? 'bg-kumo-tint' : '')}>
              <span className="relative flex-none overflow-hidden rounded-md">
                <Thumb video={video} className="aspect-video w-24" />
                {video.duration !== null && video.state === 'ready' && <span className="absolute right-1 bottom-1 rounded bg-black/70 px-1 text-[10px] text-white tabular-nums">
                  {duration(video.duration)}</span>}
              </span>
              <span className="grid min-w-0 flex-1 gap-1">
                <span className="flex min-w-0 items-center gap-1.5 text-sm font-medium">
                  <span className="truncate">{video.name || video.uid}</span>
                  {video.requireSignedURLs && <LockSimpleIcon size={12} className="flex-none text-kumo-subtle" aria-label={t('st_signed')} />}
                </span>
                <span className="flex items-center gap-2 text-xs text-kumo-subtle">
                  <StateBadge video={video} />
                  {video.size !== null && <span className="tabular-nums">{formatBytes(video.size, i18n.resolvedLanguage)}</span>}
                </span>
              </span>
            </button>
          </li>)}
        </ul>}
    <LoadMore hasMore={Boolean(list.hasNextPage)} loading={list.isFetchingNextPage} onLoad={() => void list.fetchNextPage()}
      summary={videos.length > 0 && (total !== null ? t('st_shownOf', { shown: count.format(videos.length), total: count.format(total) }) : undefined)} />
  </section>}>
    {selected
      ? <VideoDetail key={selected.uid} accountId={accountId} q={q} video={selected} canWrite={canWrite} onDelete={() => remove(selected)} />
      : list.isPending && <SkeletonBlock className="h-96 rounded-xl" />}
  </SplitView>;
}

// =======================================================================================
// Live inputs
// =======================================================================================

function LiveInputDialog({ accountId, input, onClose, onSaved }: {
  accountId: string;
  input?: StreamLiveInput;
  onClose: () => void;
  onSaved: (uid: string) => void;
}) {
  const { t } = useTranslation();
  const [name, setName] = useState(input?.name ?? '');
  const [recordingMode, setRecordingMode] = useState<StreamRecordingMode>(input?.recordingMode ?? 'automatic');
  const [retention, setRetention] = useState(input?.deleteRecordingAfterDays ? String(input.deleteRecordingAfterDays) : '');
  const [signed, setSigned] = useState(input?.requireSignedURLs ?? false);
  const values = { name, recordingMode, deleteRecordingAfterDays: retention.trim() ? Number(retention) : null, requireSignedURLs: signed };
  const save = useMutation({
    mutationFn: async () => {
      const result = input ? await streamApi.updateLiveInput(accountId, input.uid, values) : await streamApi.createLiveInput(accountId, values);
      return result.liveInput;
    },
    onSuccess: async (saved) => {
      notify.success(input ? t('saved') : t('st_liveCreated'), saved.name ?? saved.uid);
      onSaved(saved.uid);
      await queryClient.invalidateQueries({ queryKey: streamKeys.liveInputs(accountId) });
    },
  });
  const check = useFormCheck(CreateLiveInputSchema, values, save.error);
  const dirty = input
    ? name !== (input.name ?? '') || recordingMode !== input.recordingMode || values.deleteRecordingAfterDays !== input.deleteRecordingAfterDays || signed !== input.requireSignedURLs
    : Boolean(name.trim());
  return <Modal title={input ? t('st_editLive') : t('st_createLive')} description={input ? undefined : t('st_createLiveHint')} onClose={onClose} busy={save.isPending} dirty={dirty}>
    <form className="grid gap-4" noValidate onSubmit={check.submit(() => save.mutate())}>
      <Input label={t('st_liveName')} value={name} autoFocus autoComplete="off" placeholder={t('st_liveNamePlaceholder')}
        onChange={(event) => setName(event.target.value)} {...check.field('name')} />
      <Select label={t('st_recording')} value={recordingMode} onChange={(next) => setRecordingMode(next as StreamRecordingMode)}
        description={t('st_recordingHint_' + recordingMode)} options={STREAM_RECORDING_MODES.map((value) => ({ value, label: t('st_recording_' + value) }))} />
      {recordingMode === 'automatic' && <Input label={t('st_retention')} type="number" min={30} inputMode="numeric" value={retention} placeholder={t('st_retentionKeep')}
        description={t('st_retentionHint')} onChange={(event) => setRetention(event.target.value)} {...check.field('deleteRecordingAfterDays')} />}
      <div className="grid gap-1">
        <Switch size="sm" label={t('st_requireSigned')} checked={signed} onCheckedChange={setSigned} />
        <p className="text-xs text-kumo-subtle">{t('st_liveSignedHint')}</p>
      </div>
      <ErrorNotice error={save.error} fields={check.shownAt} />
      <FormActions submit={input ? t('save') : t('st_createLive')} onClose={onClose} busy={save.isPending} />
    </form>
  </Modal>;
}

function LiveKeys({ keys }: { keys: StreamLiveInputKeys }) {
  const { t } = useTranslation();
  return <div className="grid gap-3">
    {keys.rtmps.streamKey && <CopyRow label={t('st_rtmpsKey')} value={keys.rtmps.streamKey} />}
    {keys.srt.passphrase && <CopyRow label={t('st_srtPassphrase')} value={keys.srt.passphrase} />}
    {keys.webRtc.url && <CopyRow label={t('st_webRtcUrl')} value={keys.webRtc.url} />}
  </div>;
}

function LiveInputDetail({ accountId, summary, canWrite, onDelete }: { accountId: string; summary: StreamLiveInputSummary; canWrite: boolean; onDelete: () => void }) {
  const { t } = useTranslation();
  const [editing, setEditing] = useState(false);
  const detail = useQuery({ queryKey: streamKeys.liveInput(accountId, summary.uid), queryFn: ({ signal }) => streamApi.liveInput(accountId, summary.uid, signal) });
  const reveal = useMutation({ mutationFn: () => streamApi.revealLiveKeys(accountId, summary.uid) });
  const input = detail.data?.liveInput;
  const connected = input?.status === 'connected';
  return <>
    <Panel title={<span className="flex min-w-0 items-center gap-2"><span className="truncate">{summary.name || summary.uid}</span>
      {input && <Badge variant={connected ? 'success' : 'neutral'}>{connected ? t('st_live_connected') : t('st_live_idle')}</Badge>}</span>}
      actions={canWrite && <RowActions actions={[
        { label: t('st_editLive'), icon: PencilSimpleIcon, disabled: !input, onSelect: () => setEditing(true) },
        { label: t('st_deleteLive'), icon: TrashIcon, danger: true, separated: true, onSelect: onDelete },
      ]} />}>
      {detail.isPending
        ? <div className="p-4"><SkeletonBlock className="h-40 rounded-lg" /></div>
        : detail.isError
          ? <div className="p-4"><ErrorNotice error={detail.error} retry={() => void detail.refetch()} /></div>
          : <>
            <div className="grid gap-4 p-4">
              <DetailList items={[
                [t('st_uid'), <code className="font-mono text-xs">{detail.data.liveInput.uid}</code>],
                [t('st_recording'), t('st_recording_' + detail.data.liveInput.recordingMode)],
                detail.data.liveInput.recordingMode === 'automatic' && [t('st_retention'), detail.data.liveInput.deleteRecordingAfterDays
                  ? t('st_retentionDays', { count: detail.data.liveInput.deleteRecordingAfterDays }) : t('st_retentionKeep')],
                [t('st_requireSigned'), detail.data.liveInput.requireSignedURLs ? t('yes') : t('no')],
                [t('st_created'), <IsoDate value={detail.data.liveInput.created} />],
              ]} />
            </div>
            <div className="grid gap-3 border-t border-kumo-hairline p-4">
              <h3 className="text-sm font-medium">{t('st_ingest')}</h3>
              <p className="text-xs text-kumo-subtle">{t('st_ingestHint')}</p>
              {detail.data.liveInput.rtmpsUrl && <CopyRow label={t('st_rtmpsUrl')} value={detail.data.liveInput.rtmpsUrl} />}
              {detail.data.liveInput.srtUrl && <CopyRow label={t('st_srtUrl')} value={detail.data.liveInput.srtUrl} />}
              {detail.data.liveInput.srtStreamId && <CopyRow label={t('st_srtStreamId')} value={detail.data.liveInput.srtStreamId} />}
              {reveal.data
                ? <LiveKeys keys={reveal.data} />
                : <HiddenSecret label={t('st_streamKeys')} canReveal={canWrite} onReveal={() => reveal.mutate()} pending={reveal.isPending} error={reveal.error}
                  needsHint={t('st_revealNeedsWrite')} />}
            </div>
            {(detail.data.liveInput.hls || detail.data.liveInput.dash) && <div className="grid gap-3 border-t border-kumo-hairline p-4">
              <h3 className="text-sm font-medium">{t('st_playback')}</h3>
              {detail.data.liveInput.hls && <CopyRow label="HLS" value={detail.data.liveInput.hls} />}
              {detail.data.liveInput.dash && <CopyRow label="DASH" value={detail.data.liveInput.dash} />}
            </div>}
          </>}
    </Panel>
    {editing && input && canWrite && <LiveInputDialog accountId={accountId} input={input} onClose={() => setEditing(false)}
      onSaved={() => {
        setEditing(false);
        void queryClient.invalidateQueries({ queryKey: streamKeys.liveInput(accountId, input.uid) });
      }} />}
  </>;
}

function LiveTab({ accountId, canWrite, creating, onCreating }: { accountId: string; canWrite: boolean; creating: boolean; onCreating: (open: boolean) => void }) {
  const { t } = useTranslation();
  const search = route.useSearch();
  const navigate = route.useNavigate();
  const list = useQuery({ queryKey: streamKeys.liveInputs(accountId), queryFn: ({ signal }) => streamApi.liveInputs(accountId, signal) });
  const inputs = list.data?.liveInputs ?? [];
  const selected = inputs.find((input) => input.uid === search.item) ?? inputs[0];
  const select = (uid: string | undefined) => void navigate({ search: (prev) => ({ ...prev, item: uid }), replace: true });
  const remove = (input: StreamLiveInputSummary) => {
    select(inputs.find((candidate) => candidate.uid !== input.uid)?.uid);
    deleteWithUndo<{ liveInputs: StreamLiveInputSummary[] }>({
      queryKey: streamKeys.liveInputs(accountId),
      hide: (data) => ({ liveInputs: data.liveInputs.filter((item) => item.uid !== input.uid) }),
      message: t('ux_deleted', { name: input.name || input.uid }),
      commit: () => streamApi.removeLiveInput(accountId, input.uid),
    });
  };
  const dialog = creating && canWrite && <LiveInputDialog accountId={accountId} onClose={() => onCreating(false)}
    onSaved={(uid) => { onCreating(false); select(uid); }} />;

  if (list.isPending) return <SplitView list={<SkeletonBlock className="h-48 rounded-xl" />}><SkeletonBlock className="h-96 rounded-xl" /></SplitView>;
  if (list.isError) return <ErrorNotice error={list.error} retry={() => void list.refetch()} />;
  if (!inputs.length) {
    return <div className="panel"><EmptyState primary icon={BroadcastIcon} title={t('st_noLive')} description={t('st_noLiveHint')}
      action={canWrite && <Button variant="primary" icon={PlusIcon} onClick={() => onCreating(true)}>{t('st_createLive')}</Button>} />{dialog}</div>;
  }
  return <SplitView list={<section className="panel overflow-clip" aria-label={t('st_liveInputs')}>
    {inputs.map((input) => <ListItem key={input.uid} selected={input.uid === selected?.uid} onSelect={() => select(input.uid)}
      title={input.name || input.uid} meta={<IsoDate value={input.created} />}
      trailing={!input.enabled && <Badge variant="outline">{t('st_live_disabled')}</Badge>} />)}
  </section>}>
    {selected && <LiveInputDetail key={selected.uid} accountId={accountId} summary={selected} canWrite={canWrite} onDelete={() => remove(selected)} />}
    {dialog}
  </SplitView>;
}

// =======================================================================================
// Signing keys
// =======================================================================================

function KeysTab({ accountId, canWrite }: { accountId: string; canWrite: boolean }) {
  const { t } = useTranslation();
  const keys = useQuery({ queryKey: streamKeys.keys(accountId), queryFn: ({ signal }) => streamApi.keys(accountId, signal) });
  const [deleting, setDeleting] = useState<string | null>(null);
  const create = useMutation({
    mutationFn: () => streamApi.createKey(accountId),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: streamKeys.keys(accountId) }),
  });
  const remove = useMutation({
    mutationFn: (id: string) => streamApi.removeKey(accountId, id),
    onSuccess: async (_, id) => {
      notify.success(t('ux_deleted', { name: id }));
      setDeleting(null);
      await queryClient.invalidateQueries({ queryKey: streamKeys.keys(accountId) });
    },
  });
  if (keys.isError) return <ErrorNotice error={keys.error} retry={() => void keys.refetch()} />;
  const list = keys.data?.keys ?? [];
  const add = canWrite && <Button icon={PlusIcon} loading={create.isPending} onClick={() => create.mutate()}>{t('st_createKey')}</Button>;
  return <Panel title={t('st_keys')} description={t('st_keysHint')} actions={list.length > 0 && add}>
    {create.error && <div className="px-4 pt-3"><ErrorNotice error={create.error} /></div>}
    {!keys.isPending && !list.length
      ? <EmptyState icon={KeyIcon} title={t('st_noKeys')} description={t('st_noKeysHint')} action={add} />
      : <DataTable label={t('st_keys')} loading={keys.isPending} minWidth="32rem" columns={tableColumns(
        [t('st_keyId'), t('st_created'), <span key="a" className="sr-only">{t('actions')}</span>], ['', '14rem', '3.5rem'],
      )}>
        {list.map((key) => <Table.Row key={key.id}>
          <Table.Cell><code className="font-mono text-xs">{key.id}</code></Table.Cell>
          <Table.Cell><IsoDate value={key.created} /></Table.Cell>
          <Table.Cell className="text-right">
            <RowActions actions={canWrite ? [{ label: t('st_deleteKey'), icon: TrashIcon, danger: true, onSelect: () => setDeleting(key.id) }] : []} />
          </Table.Cell>
        </Table.Row>)}
      </DataTable>}
    {create.data && <OnceDialog title={t('st_keyCreated')} description={t('st_keyCreatedHint', { id: create.data.key.id })} onClose={() => create.reset()}>
      <CopyRow label={t('st_keyId')} value={create.data.key.id} />
      <CopyRow label={t('st_keyPem')} value={create.data.pem} multiline />
      <CopyRow label={t('st_keyJwk')} value={create.data.jwk} multiline />
    </OnceDialog>}
    {deleting && canWrite && <TypedConfirm title={t('st_deleteKeyTitle')} name={deleting} action={t('st_deleteKey')} busy={remove.isPending} error={remove.error}
      description={t('st_deleteKeyPrompt')} onClose={() => { setDeleting(null); remove.reset(); }} onConfirm={() => remove.mutate(deleting)} />}
  </Panel>;
}

// =======================================================================================
// Watermarks
// =======================================================================================

function WatermarkDialog({ accountId, onClose }: { accountId: string; onClose: () => void }) {
  const { t } = useTranslation();
  const [source, setSource] = useState<'file' | 'url'>('file');
  const [file, setFile] = useState<File | null>(null);
  const [url, setUrl] = useState('');
  const [name, setName] = useState('');
  const [position, setPosition] = useState<StreamWatermarkPosition>('upperRight');
  const [scale, setScale] = useState('15');
  const [opacity, setOpacity] = useState('100');
  const [padding, setPadding] = useState('5');
  const [progress, setProgress] = useState<UploadProgress | null>(null);
  const fields = { name: name.trim(), position, scale: Number(scale) / 100, opacity: Number(opacity) / 100, padding: Number(padding) / 100 };
  const values = source === 'url' ? { ...fields, url } : fields;
  const save = useMutation({
    mutationFn: async () => {
      if (source === 'url') return (await streamApi.createWatermark(accountId, values)).watermark;
      setProgress({ loaded: 0, total: file!.size });
      return (await streamApi.uploadWatermark(accountId, file!, fields, new AbortController().signal, setProgress)).watermark;
    },
    onSuccess: async (watermark) => {
      notify.success(t('st_watermarkCreated'), watermark.name || watermark.uid);
      onClose();
      await queryClient.invalidateQueries({ queryKey: streamKeys.watermarks(accountId) });
    },
    onSettled: () => setProgress(null),
  });
  const check = useFormCheck(CreateWatermarkSchema, values, save.error);
  const tooBig = Boolean(file && file.size > STREAM_WATERMARK_MAX_BYTES);
  const percent = (label: string, value: string, set: (next: string) => void, path: string) =>
    <Input label={label} type="number" min={0} max={100} inputMode="numeric" value={value} onChange={(event) => set(event.target.value)} {...check.field(path)} />;
  return <Modal title={t('st_createWatermark')} description={t('st_createWatermarkHint')} onClose={onClose} busy={save.isPending} dirty={Boolean(file || url.trim() || name.trim())}>
    <form className="grid gap-4" noValidate onSubmit={check.submit(() => {
      if (source === 'url' || (file && !tooBig)) save.mutate();
    })}>
      <Segmented label={t('st_source')} size="base" fullWidth value={source} onChange={setSource} disabled={save.isPending}
        options={[{ value: 'file', label: t('st_fromFile') }, { value: 'url', label: t('st_fromUrl') }]} />
      {source === 'file'
        ? <FileDrop label={t('st_watermarkImage')} accept="image/png,image/jpeg,image/webp" file={file} onFile={setFile} maxBytes={STREAM_WATERMARK_MAX_BYTES}
          disabled={save.isPending} hint={t('st_watermarkFileHint')} />
        : <Input label={t('st_watermarkUrl')} value={url} autoFocus placeholder="https://example.com/logo.png" onChange={(event) => setUrl(event.target.value)} {...check.field('url')} />}
      <Input label={t('st_watermarkName')} value={name} autoComplete="off" placeholder={t('st_watermarkNamePlaceholder')} onChange={(event) => setName(event.target.value)} {...check.field('name')} />
      <Select label={t('st_position')} value={position} onChange={(next) => setPosition(next as StreamWatermarkPosition)}
        options={STREAM_WATERMARK_POSITIONS.map((value) => ({ value, label: t('st_position_' + value) }))} />
      <div className="grid grid-cols-3 gap-3">
        {percent(t('st_scale'), scale, setScale, 'scale')}
        {percent(t('st_opacity'), opacity, setOpacity, 'opacity')}
        {percent(t('st_padding'), padding, setPadding, 'padding')}
      </div>
      <p className="-mt-2 text-xs text-kumo-subtle">{t('st_percentHint')}</p>
      {progress && <UploadMeter progress={progress} label={t('st_uploading')} />}
      <ErrorNotice error={save.error} fields={check.shownAt} />
      <div className="flex justify-end gap-2">
        <Button onClick={onClose} disabled={save.isPending}>{t('cancel')}</Button>
        <Button type="submit" variant="primary" loading={save.isPending} disabled={source === 'file' && (!file || tooBig)}>{t('st_createWatermark')}</Button>
      </div>
    </form>
  </Modal>;
}

function WatermarksTab({ accountId, canWrite }: { accountId: string; canWrite: boolean }) {
  const { t, i18n } = useTranslation();
  const list = useQuery({ queryKey: streamKeys.watermarks(accountId), queryFn: ({ signal }) => streamApi.watermarks(accountId, signal) });
  const [creating, setCreating] = useState(false);
  const pct = (value: number) => new Intl.NumberFormat(i18n.resolvedLanguage, { style: 'percent', maximumFractionDigits: 1 }).format(value);
  const remove = (watermark: StreamWatermark) => deleteWithUndo<{ watermarks: StreamWatermark[] }>({
    queryKey: streamKeys.watermarks(accountId),
    hide: (data) => ({ watermarks: data.watermarks.filter((item) => item.uid !== watermark.uid) }),
    message: t('ux_deleted', { name: watermark.name || watermark.uid }),
    commit: () => streamApi.removeWatermark(accountId, watermark.uid),
  });
  if (list.isError) return <ErrorNotice error={list.error} retry={() => void list.refetch()} />;
  const watermarks = list.data?.watermarks ?? [];
  const add = canWrite && <Button icon={PlusIcon} onClick={() => setCreating(true)}>{t('st_createWatermark')}</Button>;
  return <Panel title={t('st_watermarks')} description={t('st_watermarksHint')} actions={watermarks.length > 0 && add}>
    {!list.isPending && !watermarks.length
      ? <EmptyState icon={StampIcon} title={t('st_noWatermarks')} description={t('st_noWatermarksHint')} action={add} />
      : <DataTable label={t('st_watermarks')} loading={list.isPending} minWidth="44rem" columns={tableColumns(
        [t('st_watermarkName'), t('st_position'), t('st_scale'), t('st_opacity'), t('st_size'), t('st_created'), <span key="a" className="sr-only">{t('actions')}</span>],
        ['24%', '', '', '', '', '', '3.5rem'],
      )}>
        {watermarks.map((watermark) => <Table.Row key={watermark.uid}>
          <Table.Cell><span className="grid min-w-0"><span className="truncate font-medium">{watermark.name || t('st_unnamed')}</span>
            <code className="truncate font-mono text-xs text-kumo-subtle">{watermark.uid}</code></span></Table.Cell>
          <Table.Cell>{t('st_position_' + watermark.position, { defaultValue: watermark.position })}</Table.Cell>
          <Table.Cell className="tabular-nums">{pct(watermark.scale)}</Table.Cell>
          <Table.Cell className="tabular-nums">{pct(watermark.opacity)}</Table.Cell>
          <Table.Cell className="tabular-nums">{watermark.width && watermark.height ? `${watermark.width} × ${watermark.height}` : '—'}
            {watermark.size !== null && <span className="block text-xs text-kumo-subtle">{formatBytes(watermark.size, i18n.resolvedLanguage)}</span>}</Table.Cell>
          <Table.Cell><IsoDate value={watermark.created} /></Table.Cell>
          <Table.Cell className="text-right">
            <RowActions actions={canWrite ? [{ label: t('delete'), icon: TrashIcon, danger: true, onSelect: () => remove(watermark) }] : []} />
          </Table.Cell>
        </Table.Row>)}
      </DataTable>}
    {creating && canWrite && <WatermarkDialog accountId={accountId} onClose={() => setCreating(false)} />}
  </Panel>;
}

// =======================================================================================
// Webhook
// =======================================================================================

function WebhookTab({ accountId, canWrite }: { accountId: string; canWrite: boolean }) {
  const { t } = useTranslation();
  const webhook = useQuery({ queryKey: streamKeys.webhook(accountId), queryFn: ({ signal }) => streamApi.webhook(accountId, signal) });
  const current = webhook.data?.webhook ?? null;
  const [url, setUrl] = useState<string | null>(null);
  const value = url ?? current?.notificationUrl ?? '';
  const [secret, setSecret] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: () => streamApi.setWebhook(accountId, value.trim()),
    onSuccess: async (result) => {
      setUrl(null);
      if (result.secret) setSecret(result.secret);
      else notify.success(t('saved'), result.webhook.notificationUrl);
      await queryClient.invalidateQueries({ queryKey: streamKeys.webhook(accountId) });
    },
  });
  const check = useFormCheck(SetStreamWebhookSchema, { notificationUrl: value.trim() }, save.error);
  const remove = (hook: StreamWebhook) => deleteWithUndo<{ webhook: StreamWebhook | null }>({
    queryKey: streamKeys.webhook(accountId),
    hide: () => ({ webhook: null }),
    message: t('st_webhookRemoved', { url: hook.notificationUrl }),
    commit: () => streamApi.removeWebhook(accountId),
  });
  if (webhook.isPending) return <SkeletonBlock className="h-48 rounded-xl" />;
  if (webhook.isError) return <ErrorNotice error={webhook.error} retry={() => void webhook.refetch()} />;
  const changed = value.trim() !== (current?.notificationUrl ?? '');
  return <Panel title={t('st_webhook')} description={t('st_webhookHint')}
    actions={canWrite && current && <Button variant="secondary-destructive" icon={TrashIcon} onClick={() => remove(current)}>{t('st_removeWebhook')}</Button>}>
    <div className="grid gap-4 p-4">
      {current
        ? <DetailList items={[
          [t('st_webhookUrl'), <span className="flex min-w-0 items-center gap-1.5"><LinkSimpleIcon size={14} className="flex-none text-kumo-subtle" aria-hidden />
            <code className="truncate font-mono text-xs">{current.notificationUrl}</code></span>],
          [t('st_webhookModified'), <IsoDate value={current.modified} />],
          [t('st_webhookSecret'), <span className="text-kumo-subtle">{t('st_webhookSecretHidden')}</span>],
        ]} />
        : <EmptyState compact icon={WebhooksLogoIcon} title={t('st_noWebhook')} description={t('st_noWebhookHint')} />}
      {canWrite && <form className="grid gap-3" noValidate onSubmit={check.submit(() => save.mutate())}>
        <Input label={current ? t('st_changeWebhook') : t('st_setWebhook')} value={value} placeholder="https://hooks.example.com/stream" autoComplete="off"
          description={t('st_webhookUrlHint')} onChange={(event) => setUrl(event.target.value)} {...check.field('notificationUrl')} />
        <ErrorNotice error={save.error} fields={check.shownAt} />
        <div className="flex justify-end gap-2">
          {url !== null && changed && <Button onClick={() => setUrl(null)} disabled={save.isPending}>{t('cancel')}</Button>}
          <Button type="submit" variant="primary" loading={save.isPending} disabled={!changed}>{current ? t('save') : t('st_setWebhookAction')}</Button>
        </div>
      </form>}
    </div>
    {secret && <OnceDialog title={t('st_webhookSecretTitle')} description={t('st_webhookSecretHint')} onClose={() => setSecret(null)}>
      <CopyRow label={t('st_webhookSecret')} value={secret} />
    </OnceDialog>}
  </Panel>;
}

// =======================================================================================
// Page
// =======================================================================================

function StreamConsole({ accountId, view, onView, dialog, onDialog }: {
  accountId: string;
  view: View;
  onView: (view: View) => void;
  dialog: 'upload' | 'live' | null;
  onDialog: (dialog: 'upload' | 'live' | null) => void;
}) {
  const { t, i18n } = useTranslation();
  const navigate = route.useNavigate();
  const canWrite = useCan(WRITE);
  const overview = useOverview(accountId);
  if (overview.isPending) return <><SkeletonBlock className="h-28 rounded-xl" /><SkeletonBlock className="h-96 rounded-xl" /></>;
  if (overview.isError) return <ErrorNotice error={overview.error} retry={() => void overview.refetch()} />;
  if (!overview.data.available) return <ProductUnavailable product="Cloudflare Stream" message={overview.data.message} notSubscribed={overview.data.notSubscribed} />;
  const count = (n: number) => new Intl.NumberFormat(i18n.resolvedLanguage, { maximumFractionDigits: 0 }).format(n);
  const { usage } = overview.data;
  return <>
    <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
      <AllowanceTile label={t('st_minutesStored')} used={usage.minutes} limit={usage.minutesLimit} format={count}
        hint={usage.minutesLimit === null ? t('st_minutesNoLimit') : undefined} />
      <AllowanceTile label={t('st_videoCount')} used={usage.videoCount} limit={null} format={count} />
    </div>
    <Tabs variant="underline" value={view} onValueChange={(next) => onView(next as View)} tabs={VIEWS.map((value) => ({ value, label: t('st_tab_' + value) }))}
      labels={{ scrollStart: t('scrollTabsLeft'), scrollEnd: t('scrollTabsRight') }} />
    {view === 'videos' && <VideosTab accountId={accountId} canWrite={canWrite} onUpload={() => onDialog('upload')} />}
    {view === 'live' && <LiveTab accountId={accountId} canWrite={canWrite} creating={dialog === 'live'} onCreating={(open) => onDialog(open ? 'live' : null)} />}
    {view === 'keys' && <KeysTab accountId={accountId} canWrite={canWrite} />}
    {view === 'watermarks' && <WatermarksTab accountId={accountId} canWrite={canWrite} />}
    {view === 'webhook' && <WebhookTab accountId={accountId} canWrite={canWrite} />}
    {dialog === 'upload' && canWrite && <UploadDialog accountId={accountId} onClose={() => onDialog(null)}
      onUploaded={(uid) => {
        onDialog(null);
        void navigate({ search: (prev) => ({ account: prev.account, item: uid }), replace: true });
      }} />}
  </>;
}

/** The header's primary action for the current tab, gone where the account has no Stream subscription. */
function HeaderAction({ accountId, view, onDialog }: { accountId: string; view: View; onDialog: (dialog: 'upload' | 'live') => void }) {
  const { t } = useTranslation();
  const overview = useOverview(accountId);
  if (!overview.data?.available) return null;
  if (view === 'videos') return <Button variant="primary" icon={UploadSimpleIcon} onClick={() => onDialog('upload')}>{t('st_upload')}</Button>;
  if (view === 'live') return <Button variant="primary" icon={VideoCameraIcon} onClick={() => onDialog('live')}>{t('st_createLive')}</Button>;
  return null;
}

export function StreamPage() {
  const { t } = useTranslation();
  const search = route.useSearch();
  const navigate = route.useNavigate();
  const view: View = VIEWS.find((value) => value === search.view) ?? 'videos';
  const [dialog, setDialog] = useState<'upload' | 'live' | null>(null);
  const onView = (next: View) => void navigate({ search: (prev) => ({ account: prev.account, view: next === 'videos' ? undefined : next }), replace: true });
  return <AccountPage title={t('nav_stream')} description={t('st_pageDescription')} account={search.account} needs={[WRITE]}
    actions={(accountId, canWrite) => canWrite && <HeaderAction accountId={accountId} view={view} onDialog={setDialog} />}>
    {(accountId) => <StreamConsole accountId={accountId} view={view} onView={onView} dialog={dialog} onDialog={setDialog} />}
  </AccountPage>;
}
