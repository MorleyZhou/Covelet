import { tr, getLocale } from "../i18n/index.js";
import { useContext, useEffect, useRef, useState } from 'react';
import { PresentationContext } from '../lib/presentation.js';
import { LockKey, ArrowsClockwise, CheckCircle, WarningCircle } from '@phosphor-icons/react';
import { Disclosure } from './ui/disclosure.jsx';
import CloudHistory from './CloudHistory.jsx';
import { requestBackgroundCloudSync } from '../lib/cloud-sync-background.js';
import { validateCloudConfig, cloudOrigins } from '../lib/cloud-providers.js';
import { authorizeCloudDrive, cloudOAuthInfo } from '../lib/cloud-oauth.js';
import { isDriveDownloadOrigin } from '../lib/cloud-drive-providers.js';
import { publicCloudClientId } from '../lib/cloud-client-config.js';
import { cloudProviderLabel, SYNC_PROVIDERS, finishCloudSetup, requireCloudSyncSuccess } from '../lib/cloud-connection.js';
import { validateCloudPassword } from '../lib/cloud-crypto.js';
import { userErrorMessage } from '../lib/user-error.js';
import { conflictRecordPreview } from '../lib/cloud-conflict-preview.js';
import { requestSiteAccess } from '../lib/site-info.js';
import {
  loadCloudSyncSettings, testCloudConnection, saveCloudSyncSettings, unlockCloudSync, lockCloudSync, useLocalOnlyCloudSync,
  supportsCloudSync, getCloudSyncStatus, subscribeCloudSyncStatus, acceptBackgroundCloudSyncStatus, getCloudSyncRuns,
  previewCloudSyncMerge, applyCloudSyncMerge, undoCloudSyncMerge, getCloudSyncMergeRecovery,
  changeCloudSyncPassword,
} from '../lib/cloud-sync.js';
import './cloud-sync.css';
import { Button } from './ui/button.jsx';
import { Input } from './ui/input.jsx';
import { Switch } from './ui/switch.jsx';

const blank = { provider: 'webdav', endpoint: '', bucket: '', region: 'cn-hangzhou', addressStyle: 'path', clientId: '', owner: '', repo: '', project: '', branch: 'main', prefix: 'covelet' };
const emptySecrets = { accessKeyId: '', secretAccessKey: '', sessionToken: '', token: '', refreshToken: '', expiresAt: '', authMode: '', username: '', appPassword: '' };
const driveProviders = new Set(['onedrive', 'gdrive', 'dropbox']);
const editableErrors = new Set(['CLOUD_INVALID_CONFIG', 'CLOUD_AUTH', 'CLOUD_FORBIDDEN', 'CLOUD_NOT_FOUND', 'CLOUD_DECRYPT', 'CLOUD_OSS_VERSIONING_CHECK']);
function profileOf(draft) {
  const { provider, endpoint, bucket, region, addressStyle, clientId, owner, repo, project, branch, prefix } = draft;
  if (driveProviders.has(provider)) return validateCloudConfig({ provider, prefix, ...(clientId && provider !== 'gdrive' && { clientId }) });
  if (provider === 's3') return validateCloudConfig({ provider, endpoint, bucket, region, addressStyle, prefix });
  if (provider === 'gitlab') return validateCloudConfig({ provider, endpoint, project, branch, prefix });
  if (provider === 'webdav') return validateCloudConfig({ provider, endpoint, prefix });
  return validateCloudConfig(provider === 'github' ? { provider, owner, repo, branch, prefix }
    : provider === 'oss' ? { provider, endpoint, bucket, region, prefix } : { provider, endpoint, bucket, prefix });
}
function targetLabel(profile) {
  if (profile.provider === 'github') return `${profile.owner}/${profile.repo} · ${profile.branch} / ${profile.prefix}`;
  if (profile.provider === 'gitlab') return `${profile.endpoint} / ${profile.project} · ${profile.branch} / ${profile.prefix}`;
  if (profile.provider === 'webdav') return `${profile.endpoint}${profile.prefix}`;
  if (driveProviders.has(profile.provider)) return `${cloudProviderLabel(profile.provider)} / ${profile.prefix}`;
  return `${profile.endpoint} · ${profile.bucket} / ${profile.prefix}`;
}

function syncComplete(lastSync) {
  return lastSync ? tr('同步完成 · {0}', [new Date(lastSync).toLocaleTimeString(getLocale(), { hour: '2-digit', minute: '2-digit' })]) : tr('同步完成。');
}

function cleanupMessage(outcome) {
  if (outcome === 'files-cleaned') return tr('已清理云端旧同步文件。');
  if (outcome === 'indexes-cleaned') return tr('旧同步索引已清理。历史数据块仍保留。');
  if (outcome === 'unsupported') return tr('当前存储服务暂不支持安全清理旧版本。');
  if (outcome === 'retained') return tr('未能确认旧索引已清理。');
  if (outcome === 'deferred') return tr('旧版本等待验证后清理。');
  return undefined;
}

export function CloudSyncSummary({ id, extension, metadata, demo = false, onOpen }) {
  const [saved, setSaved] = useState(null), [status, setStatus] = useState(() => getCloudSyncStatus());
  const [loadError, setLoadError] = useState(false);
  useEffect(() => {
    if (demo) return;
    let active = true;
    loadCloudSyncSettings().then((value) => { if (active) setSaved(value); }).catch(() => { if (active) setLoadError(true); });
    const off = subscribeCloudSyncStatus((value) => { if (active) setStatus(value); });
    return () => { active = false; off(); };
  }, [demo]);
  const label = loadError ? tr("配置读取失败") : status.phase === 'error' ? tr("同步失败") : status.phase === 'syncing' ? tr("同步中") : saved?.profile ? (status.unlocked ? tr("已解锁") : tr("需解锁")) : '';
  return <Button variant="unstyled" size="unstyled" id={id} type="button" className="extension-item" onClick={onOpen}>
    <span className="extension-item-icon extension-sync-icon"><ArrowsClockwise size="54%" weight="bold" aria-hidden="true" /></span>
    <span className="extension-item-content"><strong>{extension.name}</strong><span className="extension-item-description">{extension.description}</span><span className="extension-item-meta">{[label, metadata].filter(Boolean).join(' · ')}</span></span>
    <span className="extension-item-action">{saved?.profile ? tr("管理") : tr("配置")}</span>
  </Button>;
}

export default function CloudSyncSettings({ demo = false, onBusyChange = () => {}, introduction, onLocalOnly = () => {}, onNotice = () => {}, toastVisible = false }) {
  const presentation = useContext(PresentationContext);
  const presentationActive = useRef(presentation.active);
  presentationActive.current = presentation.active;
  const [draft, setDraft] = useState(blank), [secrets, setSecrets] = useState(emptySecrets);
  const [password, setPassword] = useState(''), [autoSync, setAutoSync] = useState(false);
  const [passwordChangeOpen, setPasswordChangeOpen] = useState(false);
  const [credentialReentry, setCredentialReentry] = useState(false);
  const [currentSyncPassword, setCurrentSyncPassword] = useState(''), [nextSyncPassword, setNextSyncPassword] = useState(''), [confirmedSyncPassword, setConfirmedSyncPassword] = useState('');
  const [saved, setSaved] = useState(null), [status, setStatus] = useState(() => getCloudSyncStatus());
  const [operationBusy, setBusy] = useState(false), [feedback, setFeedback] = useState(null);
  const [authorizing, setAuthorizing] = useState(false);
  const authorizationRequest = useRef(null), mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; authorizationRequest.current?.abort(); }; }, []);
  const busy = operationBusy || status.phase === 'syncing';
  const [draftTest, setDraftTest] = useState(null);
  const [connectionTestFailed, setConnectionTestFailed] = useState(false);
  const [runs, setRuns] = useState([]);
  const [mergePreview, setMergePreview] = useState(null), [mergeChoices, setMergeChoices] = useState({});
  const [mergePage, setMergePage] = useState(0), [mergeRecovery, setMergeRecovery] = useState(false);
  const [mergeRecoveryError, setMergeRecoveryError] = useState(false);
  const mergeRequest = useRef(0);
  const [configuring, setConfiguring] = useState(demo), [loaded, setLoaded] = useState(demo);
  const wasUnlocked = useRef(status.unlocked);
  const previousPhase = useRef(status.phase);
  const observedSync = useRef(status.phase === 'syncing');
  const fieldsRef = useRef(null);
  const recoveryFocus = useRef(null);
  useEffect(() => {
    if (fieldsRef.current) fieldsRef.current.scrollTop = 0;
    if (configuring && recoveryFocus.current) fieldsRef.current?.querySelector(recoveryFocus.current)?.focus();
    recoveryFocus.current = null;
  }, [configuring]);
  const available = supportsCloudSync();
  const isGitStorage = draft.provider === 'github' || draft.provider === 'gitlab';
  const isDriveStorage = driveProviders.has(draft.provider);
  const oauthInfo = isDriveStorage ? cloudOAuthInfo({ provider: draft.provider, clientId: draft.clientId }) : null;
  let currentProfile = null;
  try { currentProfile = profileOf(draft); } catch { /* Incomplete connection draft. */ }
  const connectionMatches = Boolean(saved?.profile) && JSON.stringify(currentProfile) === JSON.stringify(saved.profile);
  useEffect(() => {
    if (demo) return;
    let active = true;
    let refreshId = 0;
    function refreshSyncResults() {
      const id = ++refreshId;
      getCloudSyncRuns().then(items => { if (active && id === refreshId) setRuns(items); }).catch(() => {});
      getCloudSyncMergeRecovery().then(value => {
        if (active && id === refreshId) { setMergeRecovery(Boolean(value)); setMergeRecoveryError(false); }
      }).catch(() => { if (active && id === refreshId) setMergeRecoveryError(true); });
    }
    loadCloudSyncSettings().then((value) => {
      if (!active) return;
      setSaved(value);
      setConfiguring(!value.profile); setLoaded(true);
      if (value.profile) setDraft({ ...blank, ...value.profile });
      setAutoSync(value.autoSync);
      refreshSyncResults();
    }).catch(() => { if (active) { setFeedback({ tone: 'error', message: tr('暂时无法读取同步连接设置。') }); setLoaded(true); } });
    const off = subscribeCloudSyncStatus((value) => {
      if (active) {
        if (value.phase === 'syncing' && previousPhase.current !== 'syncing') {
          observedSync.current = true;
          setFeedback(null);
        }
        previousPhase.current = value.phase;
        setStatus(value);
        if (wasUnlocked.current && !value.unlocked) { setDraftTest(null); setConnectionTestFailed(false); setCredentialReentry(false); }
        if (value.unlocked) setCredentialReentry(false);
        wasUnlocked.current = value.unlocked;
        if (!value.unlocked) { mergeRequest.current++; setMergePreview(null); setMergeChoices({}); closePasswordChange(); }
        refreshSyncResults();
      }
    });
    return () => { active = false; mergeRequest.current++; off(); };
  }, [demo]);
  useEffect(() => {
    mergeRequest.current++;
    if (presentation.active) { setMergePreview(null); setMergeChoices({}); }
  }, [presentation.active]);
  function closePasswordChange() {
    setPasswordChangeOpen(false); setCurrentSyncPassword(''); setNextSyncPassword(''); setConfirmedSyncPassword('');
  }
  function resetTest() { mergeRequest.current++; setDraftTest(null); setFeedback(null); setMergePreview(null); setMergeChoices({}); closePasswordChange(); }
  function patch(value) { resetTest(); setDraft((current) => ({ ...current, ...value })); }
  function showFailure(reason, operation) {
    const message = userErrorMessage(reason, tr('同步操作未完成，本机数据已保留。'));
    setFeedback({ tone: 'error', message, operation, code: reason?.code, downloadOrigin: reason?.downloadOrigin });
    if (operation) onNotice({ kind: 'error', text: operation === 'test' ? tr('测试失败') : operation === 'password' ? tr('密码修改未完成') : operation === 'authorize' ? tr('存储授权未完成，请重试。') : tr('同步失败'), detail: message });
  }
  async function run(action, { progress, operation } = {}) {
    const blocksPage = operation !== 'sync';
    setBusy(true);
    if (blocksPage) onBusyChange(true);
    onNotice(null);
    observedSync.current = false;
    setFeedback(progress ? { tone: 'progress', message: progress } : null);
    try {
      const message = await action();
      const current = getCloudSyncStatus();
      const conflict = operation === 'sync' && current.phase === 'conflict';
      setFeedback(message ? { tone: conflict ? 'info' : 'success', message } : null);
      setStatus(current);
      if (operation === 'test') onNotice({ kind: 'success', text: tr('测试通过'), detail: message });
      if (operation === 'sync' && !conflict) onNotice({ kind: 'success', text: tr('同步成功'), detail: cleanupMessage(current.cleanup) });
    } catch (reason) {
      if (operation === 'authorize' && reason?.code === 'CLOUD_OAUTH_CANCELLED') { setFeedback(null); return; }
      if (operation === 'test' && !configuring) setConnectionTestFailed(true);
      showFailure(reason, operation);
    }
    finally { setBusy(false); if (blocksPage) onBusyChange(false); }
  }
  async function backgroundSync(choice) {
    const result = await requestBackgroundCloudSync(choice);
    acceptBackgroundCloudSyncStatus(result);
    return result;
  }
  function syncMessage(result) {
    if (result?.phase === 'conflict') return tr('有冲突待处理');
    requireCloudSyncSuccess(result);
    return syncComplete(result.lastSync);
  }
  function saveConnection(firstSync = false) {
    if (busy || demo) return;
    let profile;
    try {
      profile = profileOf(draft);
      validateCloudPassword(password);
    } catch (reason) { showFailure(reason, firstSync ? 'sync' : undefined); return; }
    // Request the concrete origin directly in the user's click, before any await.
    const access = available ? requestSiteAccess(cloudOrigins(profile)) : Promise.resolve(true);
    run(async () => {
      if (!await access) throw new Error(tr("未获得此存储地址的访问权限，连接未保存。"));
      const value = await finishCloudSetup({ profile, secrets, password, autoSync, firstSync, onSaved(savedConnection) {
        setSaved(savedConnection); setDraft({ ...blank, ...savedConnection.profile });
        setSecrets(emptySecrets); setPassword(''); setDraftTest(null); setConnectionTestFailed(false); setConfiguring(false);
      } }, { saveCloudSyncSettings, syncCloudNow: backgroundSync });
      setSaved(value);
      return firstSync ? syncMessage(getCloudSyncStatus()) : connectionMatches ? tr('配置已更新') : tr('配置已保存，尚未同步');
    }, firstSync ? { progress: tr('正在同步…'), operation: 'sync' } : undefined);
  }
  function testConnection() {
    if (busy || demo) return;
    let profile;
    try { profile = profileOf(draft); } catch (reason) { showFailure(reason, 'test'); return; }
    const access = requestSiteAccess(cloudOrigins(profile));
    setDraftTest(null);
    if (!configuring) {
      setConnectionTestFailed(false);
      setSaved(current => ({ ...current, connectionTest: null }));
    }
    run(async () => {
      if (!await access) throw new Error(tr('尚未授权访问这个云服务，请先在设置中授权。'));
      const result = configuring || !status.unlocked ? await testCloudConnection(profile, secrets) : await testCloudConnection();
      if (configuring || !status.unlocked) setDraftTest(result);
      else setSaved(current => ({ ...current, connectionTest: result }));
      if (draft.provider === 'webdav') return tr('连接通过，可读取目录');
      if (isDriveStorage) return tr('连接通过，可访问应用文件夹');
      return isGitStorage ? tr('连接通过，可访问仓库') : tr('连接通过，可访问存储桶');
    }, { progress: tr('正在测试连接…'), operation: 'test' });
  }
  function syncNow() {
    if (busy || !connectionMatches) return;
    run(async () => syncMessage(await backgroundSync()), { progress: tr('正在同步…'), operation: 'sync' });
  }
  function editConnection(fromError = false, code) {
    resetTest();
    onNotice(null);
    const selector = code === 'CLOUD_AUTH' ? 'input[type=password]' : 'input';
    if (configuring) fieldsRef.current?.querySelector(selector)?.focus();
    else {
      if (fromError) recoveryFocus.current = selector;
      setConfiguring(true);
    }
  }
  function credentialField(label, key, type = 'password', optional = false) {
    return <label>{label}{optional ? tr("（可选）") : ''}<Input type={type} value={secrets[key]} autoComplete="off" spellCheck={false}
      maxLength={key === 'sessionToken' || isDriveStorage ? 16384 : 2048} onChange={(event) => { resetTest(); setSecrets((current) => ({ ...current,
        ...(isDriveStorage && key === 'token' ? { refreshToken: '', expiresAt: '', authMode: 'manual' } : {}), [key]: event.target.value })); }} disabled={busy || demo} /></label>;
  }
  function authorizeDrive() {
    if (busy || demo) return;
    let profile;
    try { profile = profileOf(draft); } catch (reason) { showFailure(reason, 'authorize'); return; }
    resetTest();
    authorizationRequest.current?.abort();
    const controller = new AbortController();
    authorizationRequest.current = controller;
    setAuthorizing(true);
    // The authorization helper requests optional access before its first await.
    const authorization = authorizeCloudDrive(profile, { signal: controller.signal });
    run(async () => {
      let credentials;
      try { credentials = await authorization; }
      finally { if (mounted.current && authorizationRequest.current === controller) { setAuthorizing(false); authorizationRequest.current = null; } }
      if (!mounted.current || controller.signal.aborted) return;
      setSecrets({ ...emptySecrets, ...credentials });
      return tr('已授权，请保存同步连接。');
    }, { progress: tr('正在等待授权…'), operation: 'authorize' });
  }
  const passwordOnlyUnlock = !configuring && !status.unlocked && saved?.credentialsStored && !credentialReentry;
  const hasConflicts = status.phase === 'conflict' || status.conflicts > 0;
  const conflictRun = hasConflicts ? runs.find(run => run.outcome === 'conflict' || run.newConflictCount > 0) : null;
  function changePassword() {
    if (busy || demo || !available || !status.unlocked || !connectionMatches || hasConflicts) return;
    try {
      validateCloudPassword(currentSyncPassword); validateCloudPassword(nextSyncPassword);
      if (nextSyncPassword !== confirmedSyncPassword) throw new Error(tr('两次输入的新同步密码不一致。'));
      if (nextSyncPassword === currentSyncPassword) throw new Error(tr('新同步密码须与当前密码不同。'));
    } catch (reason) { showFailure(reason, 'password'); return; }
    run(async () => {
      await changeCloudSyncPassword(currentSyncPassword, nextSyncPassword);
      closePasswordChange(); setPassword(''); setSecrets(emptySecrets); setDraftTest(null);
      mergeRequest.current++; setMergePreview(null); setMergeChoices({});
      setSaved(await loadCloudSyncSettings());
      return tr('同步密码已更新。请用新密码重新解锁。');
    }, { progress: tr('正在检查并更新同步密码…'), operation: 'password' });
  }
  function previewMerge() {
    if (busy || !status.unlocked || !connectionMatches || !hasConflicts || presentationActive.current) return;
    const request = ++mergeRequest.current;
    run(async () => {
      const preview = await previewCloudSyncMerge();
      if (request !== mergeRequest.current || presentationActive.current || !getCloudSyncStatus().unlocked) return;
      setMergePreview(preview); setMergeChoices({}); setMergePage(0);
    }, { progress: tr('正在读取合并预览…'), operation: 'preview' });
  }
  function applyMerge() {
    if (busy || !mergePreview || !status.unlocked || !connectionMatches || presentationActive.current) return;
    run(async () => {
      await applyCloudSyncMerge({ token: mergePreview.token, choices: mergeChoices });
      setMergePreview(null); setMergeChoices({}); setMergeRecovery(true);
      return syncMessage(await backgroundSync());
    }, { progress: tr('正在应用合并…'), operation: 'sync' });
  }
  function undoMerge() {
    if (busy || !status.unlocked || !connectionMatches || presentationActive.current) return;
    run(async () => {
      await undoCloudSyncMerge();
      setMergePreview(null); setMergeChoices({});
      setMergeRecovery(Boolean(await getCloudSyncMergeRecovery()));
      return syncMessage(await backgroundSync());
    }, { progress: tr('正在撤销合并…'), operation: 'sync' });
  }
  function retryMergeRecovery() {
    if (busy) return;
    run(async () => {
      setMergeRecovery(Boolean(await getCloudSyncMergeRecovery())); setMergeRecoveryError(false);
    });
  }
  const previewPageCount = mergePreview ? Math.max(1, Math.ceil(mergePreview.rows.length / 50)) : 1;
  const mergeStatus = status => status === 'both' ? tr('两侧都改了') : status === 'deleted' ? tr('一边删了') : tr('仅一边改了');
  const previewText = value => value === undefined ? tr('此侧没有这条记录。') : conflictRecordPreview(value);
  const conflictChoice = <div className="cloud-sync-choice" role="group" aria-label={tr('合并同步记录')}>
    {presentation.active ? <Button variant="secondary" type="button" disabled={busy} onClick={presentation.requestUnlock}>{tr('解锁隐藏内容')}</Button>
      : !status.unlocked ? <p className="hint">{tr('输入同步密码后，可预览合并。')}</p> : <>
        <p className="hint">{tr('逐条检查两侧的修改，再一起应用。应用前会保留恢复前副本。')}</p>
        <Button variant="secondary" type="button" disabled={busy || !connectionMatches} onClick={previewMerge}>{tr('预览合并')}</Button>
        {mergePreview && <section className="cloud-merge-preview" aria-label={tr('合并预览')}>
          <div className="cloud-merge-heading"><strong>{tr('合并预览')}</strong><span>{tr('共 {0} 条', [mergePreview.rows.length])}</span></div>
          <ol className="cloud-merge-rows" start={mergePage * 50 + 1}>
            {mergePreview.rows.slice(mergePage * 50, (mergePage + 1) * 50).map(row => <li key={row.id} className="cloud-merge-row" data-merge-row-id={row.id}>
              <div className="cloud-merge-row-heading"><strong>{row.label}</strong><span>{mergeStatus(row.status)}</span></div>
              <label className="cloud-merge-selection">{tr('保留方式')}<select aria-label={tr('{0}：保留方式', [row.label])} value={mergeChoices[row.id] || row.choice} disabled={busy}
                onChange={event => setMergeChoices(current => ({ ...current, [row.id]: event.target.value }))}>
                <option value="merged">{tr('合并结果')}</option><option value="local">{tr('保留本机')}</option><option value="remote">{tr('保留云端')}</option>
              </select></label>
              <details className="cloud-merge-details"><summary>{tr('查看两侧内容')}</summary>
                <div className="cloud-merge-values"><div><strong>{tr('本机')}</strong><pre>{previewText(row.local)}</pre></div><div><strong>{tr('云端')}</strong><pre>{previewText(row.remote)}</pre></div></div>
                <div className="cloud-merge-result"><strong>{tr('合并结果')}</strong><pre>{previewText((mergeChoices[row.id] || row.choice) === 'local' ? row.local : (mergeChoices[row.id] || row.choice) === 'remote' ? row.remote : row.merged)}</pre></div>
              </details>
            </li>)}
          </ol>
          {previewPageCount > 1 && <nav className="cloud-merge-pagination" aria-label={tr('合并预览分页')}>
            <Button variant="ghost" type="button" disabled={busy || mergePage === 0} onClick={() => setMergePage(current => current - 1)}>{tr('上一页')}</Button>
            <span>{tr('第 {0} / {1} 页', [mergePage + 1, previewPageCount])}</span>
            <Button variant="ghost" type="button" disabled={busy || mergePage + 1 >= previewPageCount} onClick={() => setMergePage(current => current + 1)}>{tr('下一页')}</Button>
          </nav>}
          <div className="cloud-merge-actions"><Button variant="ghost" type="button" disabled={busy} onClick={() => { setMergePreview(null); setMergeChoices({}); }}>{tr('取消')}</Button>
            <Button variant="default" type="button" disabled={busy || !connectionMatches} onClick={applyMerge}>{tr('应用合并')}</Button></div>
        </section>}
      </>}
  </div>;
  function localOnly() {
    if (busy) return;
    run(async () => {
      if (!demo) setSaved(await useLocalOnlyCloudSync());
      setSecrets(emptySecrets); setPassword(''); setDraftTest(null); setAutoSync(false);
      onLocalOnly();
    });
  }
  function chooseProvider(provider) {
    if (provider === draft.provider) return;
    patch({ provider, endpoint: provider === 'gitlab' ? 'https://gitlab.com' : provider === 's3' ? 'https://s3.us-east-1.amazonaws.com' : '',
      region: provider === 's3' ? 'us-east-1' : 'cn-hangzhou', clientId: publicCloudClientId(provider) });
    setSecrets(emptySecrets); setPassword('');
  }
  function unlock() {
    if (busy || !connectionMatches) return;
    run(async () => {
      setSaved(await unlockCloudSync(passwordOnlyUnlock ? undefined : secrets, password));
      setDraftTest(null); setSecrets(emptySecrets); setPassword(''); setCredentialReentry(false);
    }, { progress: tr('正在解锁…') });
  }
  const connectionTest = configuring || !status.unlocked ? draftTest : saved?.connectionTest;
  let visibleFeedback = feedback;
  if (!configuring && status.unlocked) {
    if (status.phase === 'syncing' && !passwordChangeOpen) visibleFeedback = { tone: 'progress', message: tr('正在同步…') };
    else if (!feedback && status.phase === 'conflict') visibleFeedback = { tone: 'info', message: tr('有冲突待处理') };
    else if (!feedback && status.phase === 'error') visibleFeedback = { tone: 'error', message: status.message, operation: 'sync', code: status.code, downloadOrigin: status.downloadOrigin };
    else if (!feedback && observedSync.current && status.phase === 'saved') visibleFeedback = { tone: 'success', message: syncComplete(status.lastSync) };
  }
  const failedOperation = visibleFeedback?.operation;
  const downloadOrigin = draft.provider === 'onedrive' && isDriveDownloadOrigin(visibleFeedback?.downloadOrigin) ? visibleFeedback.downloadOrigin : null;
  function grantDownloadAccess() {
    if (busy || !downloadOrigin) return;
    const access = requestSiteAccess(downloadOrigin);
    run(async () => {
      if (!await access) throw new Error(tr('尚未授权访问这个云服务，请先在设置中授权。'));
      return tr('下载域名已授权，请重试同步。');
    });
  }
  const editAfterError = editableErrors.has(visibleFeedback?.code);
  function recoveryLabel(operation, label) {
    return failedOperation === operation ? editAfterError ? tr('修改配置') : tr('重试') : label;
  }
  return <form className="cloud-sync-form form-stack" onSubmit={(event) => {
    event.preventDefault();
    if (event.nativeEvent?.isComposing || busy || !loaded) return;
    if (configuring) saveConnection(true);
    else if (passwordChangeOpen) changePassword();
    else if (!status.unlocked) unlock();
  }}>
    <div ref={fieldsRef} className="settings-scroll cloud-sync-fields">
      {introduction}
      {!loaded && <p className="hint" role="status">{tr('正在读取同步设置…')}</p>}
      {saved?.profile && !configuring && <section className="cloud-settings-group" aria-labelledby="cloud-connection-heading">
        <h3 id="cloud-connection-heading">{tr('连接')}</h3>
        <div className="cloud-settings-row">
          <div><strong>{cloudProviderLabel(saved.profile.provider)}</strong><p className="cloud-sync-target">{targetLabel(saved.profile)}</p></div>
          {!(failedOperation && editAfterError) && <Button variant="ghost" type="button" className="button quiet" disabled={busy} onClick={() => editConnection()}>{tr('修改配置')}</Button>}
        </div>
        <p className="connection-state">{status.unlocked ? tr('已解锁') : tr('同步已锁定')}</p>
        {passwordOnlyUnlock && <Button variant="ghost" type="button" disabled={busy} onClick={() => { setCredentialReentry(true); setSecrets(emptySecrets); setPassword(''); setFeedback(null); }}>{tr('重新填写访问凭据')}</Button>}
        <div className="cloud-settings-row">
          <span>{draft.provider === 'webdav' ? tr('目录读取') : isGitStorage ? tr('仓库访问') : isDriveStorage ? tr('应用文件夹访问') : tr('存储桶访问')}</span>
          <span className="cloud-settings-value">{connectionTest ? tr('已通过') : connectionTestFailed ? tr('未通过') : tr('待测试')}</span>
        </div>
        {!status.unlocked && !passwordOnlyUnlock && <p className="hint">{tr('请补填一次访问凭据。同步成功后，只需用同步密码解锁。')}</p>}
      </section>}
      {configuring && <label className="cloud-provider-choice">{tr('选择存储')}
        <select className="cloud-select cloud-provider-select" aria-label={tr('选择存储')} value={draft.provider} disabled={busy || demo} onChange={event => chooseProvider(event.target.value)}>
          {SYNC_PROVIDERS.map(provider => <option key={provider} value={provider}>{cloudProviderLabel(provider)}</option>)}
        </select>
      </label>}
      {configuring && <>
      {draft.provider === 'github' ? <>
        <label>{tr("仓库所有者")}<Input value={draft.owner} maxLength={100} spellCheck={false} disabled={busy || demo} onChange={(e) => patch({ owner: e.target.value })} /></label>
        <label>{tr("仓库名称")}<Input value={draft.repo} maxLength={100} spellCheck={false} disabled={busy || demo} onChange={(e) => patch({ repo: e.target.value })} /></label>
        <label>{tr("分支")}<Input value={draft.branch} maxLength={200} spellCheck={false} disabled={busy || demo} onChange={(e) => patch({ branch: e.target.value })} /></label>
      </> : draft.provider === 'gitlab' ? <>
        <label>{tr("GitLab 服务地址")}<Input type="text" inputMode="url" value={draft.endpoint} maxLength={600} spellCheck={false} disabled={busy || demo} onChange={(e) => patch({ endpoint: e.target.value })} /></label>
        <label>{tr("项目 ID 或完整路径")}<Input value={draft.project} placeholder="group/project" maxLength={300} spellCheck={false} disabled={busy || demo} onChange={(e) => patch({ project: e.target.value })} /></label>
        <label>{tr("分支")}<Input value={draft.branch} maxLength={200} spellCheck={false} disabled={busy || demo} onChange={(e) => patch({ branch: e.target.value })} /></label>
      </> : draft.provider === 'webdav' ? <>
        <label>{tr('服务器地址')}<Input type="text" inputMode="url" value={draft.endpoint} placeholder="https://dav.jianguoyun.com/dav/" maxLength={1000} autoComplete="off" spellCheck={false} disabled={busy || demo} onChange={(e) => patch({ endpoint: e.target.value })} /></label>
      </> : isDriveStorage ? <>
        {draft.provider !== 'gdrive' && <label>{draft.provider === 'dropbox' ? 'App Key' : 'Client ID'}<Input value={draft.clientId} maxLength={256} autoComplete="off" spellCheck={false} disabled={busy || demo}
          onChange={(event) => { patch({ clientId: event.target.value }); setSecrets(emptySecrets); }} /></label>}
      </> : <>
        <label>{draft.provider === 'r2' ? tr("账户 API 地址") : draft.provider === 's3' ? tr('S3 服务地址') : tr("Bucket 访问域名")}<Input type="text" inputMode="url" value={draft.endpoint} autoComplete="off" spellCheck={false} maxLength={600}
          placeholder={draft.provider === 'r2' ? tr("https://<账户ID>.r2.cloudflarestorage.com") : draft.provider === 's3' ? 'https://s3.us-east-1.amazonaws.com' : 'https://<bucket>.oss-cn-hangzhou.aliyuncs.com'} disabled={busy || demo} onChange={(e) => patch({ endpoint: e.target.value })} /></label>
        <label>{tr("Bucket 名称")}<Input value={draft.bucket} maxLength={63} spellCheck={false} disabled={busy || demo} onChange={(e) => patch({ bucket: e.target.value })} /></label>
        {['s3', 'oss'].includes(draft.provider) && <label>{tr("地域")}<Input value={draft.region} maxLength={80} spellCheck={false} disabled={busy || demo} onChange={(e) => patch({ region: e.target.value })} /></label>}
        {draft.provider === 's3' && <label>{tr('桶地址格式')}<select className="cloud-select cloud-address-style" aria-label={tr('桶地址格式')} value={draft.addressStyle} disabled={busy || demo} onChange={(event) => patch({ addressStyle: event.target.value })}>
          <option value="path">{tr('路径式（MinIO 等）')}</option><option value="virtual">{tr('虚拟主机式（AWS S3 等）')}</option>
        </select></label>}
      </>}
      <label>{tr('保存目录')}<Input value={draft.prefix} maxLength={300} spellCheck={false} aria-describedby={draft.provider === 'webdav' ? 'cloud-directory-help' : undefined} disabled={busy || demo} onChange={(e) => patch({ prefix: e.target.value })} /></label>
      {draft.provider === 'webdav' && <p className="hint" id="cloud-directory-help">{tr('请先在服务器上创建此目录。')}</p>}
      </>}
      {(configuring || saved?.profile && !status.unlocked && !passwordOnlyUnlock) && <>
      {isDriveStorage ? <>
        <div className="cloud-settings-row"><Button variant="secondary" type="button" disabled={busy || demo || !available || !oauthInfo?.supported || !oauthInfo?.configured && draft.provider === 'gdrive'} onClick={authorizeDrive}>{tr('授权 {0}', [cloudProviderLabel(draft.provider)])}</Button>
          {authorizing && <Button variant="ghost" type="button" onClick={() => authorizationRequest.current?.abort()}>{tr('取消授权')}</Button>}
          {secrets.token && <span className="connection-state">{tr('已填写访问凭据')}</span>}</div>
        {draft.provider === 'gdrive' && !oauthInfo?.configured && <p className="hint">{tr('Chrome 授权需先在构建中配置 Google Client ID。其他浏览器可填写访问令牌。')}</p>}
        {!oauthInfo?.supported && <p className="hint">{tr('当前浏览器不支持此账户授权，请填写访问令牌。')}</p>}
        <Disclosure className="context-help" title={tr('手动填写访问令牌')}>{credentialField(tr('访问令牌'), 'token')}
          <p className="hint">{tr('访问令牌到期后需要重新填写；浏览器授权可自动续期。')}</p></Disclosure>
        <Disclosure className="context-help" title={tr('授权应用配置')}>
          <p className="hint">{draft.provider === 'gdrive' ? tr('Google Drive 使用 drive.appdata 权限，只访问本应用的数据文件夹。') : draft.provider === 'onedrive'
            ? tr('在 Microsoft Entra 注册公共客户端应用，授予 Files.ReadWrite.AppFolder 和 offline_access 权限。') : tr('在 Dropbox 创建 App Folder 应用，启用文件元数据和内容读写权限。')}</p>
          {oauthInfo?.redirectUri && <p className="cloud-sync-target">{tr('回调地址：{0}', [oauthInfo.redirectUri])}</p>}
          <p className="hint">{tr('只需公开的 Client ID 或 App Key，不填写 Client Secret。')}</p>
        </Disclosure>
      </> : isGitStorage ? credentialField(tr("{0} 访问令牌", [draft.provider === 'github' ? 'GitHub' : 'GitLab']), 'token') : draft.provider === 'webdav' ? <>
        {credentialField(tr('用户名'), 'username', 'text')}
        {credentialField(tr('应用密码'), 'appPassword')}
      </> : <>
        {credentialField('Access Key ID', 'accessKeyId', 'text')}
        {credentialField('Secret Access Key', 'secretAccessKey')}
        <Disclosure className="context-help" title={tr('临时安全令牌')}>{credentialField(tr("临时安全令牌"), 'sessionToken', 'password', true)}</Disclosure>
      </>}
      </>}
      {(configuring || saved?.profile && !status.unlocked) && <>
      <label>{tr('同步密码')}<Input type="password" value={password} maxLength={1024} autoComplete={configuring ? 'new-password' : 'current-password'} aria-describedby={configuring ? 'cloud-password-help' : undefined} disabled={busy || demo} onChange={(e) => { setPassword(e.target.value); setFeedback(null); }} /></label>
      {configuring && <p className="hint" id="cloud-password-help">{tr('至少 12 个字符。其他设备使用同一密码。密码无法找回。')}</p>}
      </>}
      {configuring && <>
      <label className="check-label"><Switch checked={autoSync} disabled={busy || demo} onCheckedChange={(nextChecked) => setAutoSync(nextChecked)} />{tr('首次同步成功后自动同步')}</label>
      </>}
      {configuring && <Disclosure className="context-help" title={tr("连接要求")}>
      <p className="hint">{tr('测试检查所选存储的读取权限。')}</p>
      {draft.provider === 'r2' && <p className="hint">{tr("创建专用 Bucket，并使用仅限该 Bucket 对象读写的 API 凭据。")}</p>}
      {draft.provider === 's3' && <p className="hint">{tr('使用 HTTPS S3 API 地址和桶所在地域。凭据需具备列举、读取和条件写入权限；服务必须支持 If-None-Match。')}</p>}
      {isDriveStorage && <p className="hint">{tr('请在其他设备使用相同的授权应用、账号和保存目录。')}</p>}
      {draft.provider === 'github' && <p className="hint">{tr("建议使用私有仓库及仅限该仓库 Contents 读写的令牌；同步会生成仓库提交。")}</p>}
      {draft.provider === 'gitlab' && <p className="hint">{tr("先创建私有项目和分支，使用具备 API 写权限的专用令牌；同步会生成仓库提交。")}</p>}
      {draft.provider === 'webdav' && <p className="hint">{tr('使用 HTTPS 地址和应用密码。')}</p>}
      {draft.provider === 'oss' && <p className="hint">{tr("使用从未开启版本控制的专用 Bucket；凭据需具备对象读写、列举及读取 Bucket 版本状态的权限。")}</p>}
      </Disclosure>}
      {demo ? <p className="hint" role="status">{tr("演示模式无法连接存储。")}</p> : !available && <p className="hint" role="status">{tr("请在 Chrome 或 Edge 扩展中连接存储。")}</p>}
      {saved?.profile && !configuring && <section className="cloud-settings-group" aria-labelledby="cloud-sync-heading">
        <h3 id="cloud-sync-heading">{tr('同步')}</h3>
        {(status.lastSync > 0 || status.pending > 0) && <div className="cloud-tool-sync-status">
          {status.lastSync > 0 && <span>{tr('上次成功 · {0}', [new Date(status.lastSync).toLocaleString(getLocale())])}</span>}
          {status.pending > 0 && <span>{tr('待同步：{0} 项', [status.pending])}</span>}
        </div>}
        {saved.autoSync && <p className="hint">{tr('自动同步已开启。')}</p>}
        {mergeRecovery && <div className="cloud-sync-choice"><Button variant="secondary" type="button" disabled={busy || !status.unlocked || !connectionMatches || presentation.active} onClick={undoMerge}>{tr('撤销上次合并')}</Button></div>}
        {mergeRecoveryError && <div className="cloud-settings-row"><p className="hint" role="status">{tr('恢复前副本暂时无法读取。')}</p><Button variant="ghost" type="button" disabled={busy} onClick={retryMergeRecovery}>{tr('重试')}</Button></div>}
        {(runs.length > 0 || hasConflicts) && <Disclosure className="context-help cloud-sync-run-history" title={tr('同步记录')} defaultOpen>
          <ul className={`cloud-sync-runs${mergePreview ? ' has-merge-preview' : ''}`}>
            {hasConflicts && !conflictRun && <li><strong>{tr('有冲突待处理')}</strong>{conflictChoice}</li>}
            {runs.map(run => <li key={run.id} data-sync-run-id={run.id}>
              <time dateTime={new Date(run.startedAt).toISOString()}>{new Date(run.startedAt).toLocaleString(getLocale())}</time>
              <strong>{run.outcome === 'conflict' || run.newConflictCount > 0 ? tr('有冲突') : run.outcome === 'success' ? tr('同步成功') : tr('同步失败')}</strong>
              {conflictRun?.id === run.id && conflictChoice}
            </li>)}
          </ul>
        </Disclosure>}
      </section>}
      {saved?.profile && !configuring && status.unlocked && <section className="cloud-settings-group cloud-password-change" aria-labelledby="cloud-password-change-heading">
        <div className="cloud-settings-row"><h3 id="cloud-password-change-heading">{tr('同步密码')}</h3>
          {!passwordChangeOpen && <Button variant="ghost" type="button" disabled={busy || demo || !available || !connectionMatches || hasConflicts} onClick={() => { setFeedback(null); setPasswordChangeOpen(true); }}>{tr('修改同步密码')}</Button>}</div>
        {passwordChangeOpen && <>
          <p className="hint" id="cloud-password-change-help">{tr('会更新当前云端同步数据。其他设备需用新密码重新解锁；已下载的副本不受影响。备份文件的密码需要单独设置。')}</p>
          <label>{tr('当前同步密码')}<Input type="password" autoComplete="current-password" value={currentSyncPassword} maxLength={1024} disabled={busy} aria-describedby="cloud-password-change-help" onChange={event => { setCurrentSyncPassword(event.target.value); setFeedback(null); }} /></label>
          <label>{tr('新同步密码')}<Input type="password" autoComplete="new-password" value={nextSyncPassword} maxLength={1024} disabled={busy} onChange={event => { setNextSyncPassword(event.target.value); setFeedback(null); }} /></label>
          <label>{tr('确认新同步密码')}<Input type="password" autoComplete="new-password" value={confirmedSyncPassword} maxLength={1024} disabled={busy} onChange={event => { setConfirmedSyncPassword(event.target.value); setFeedback(null); }} /></label>
          <p className="hint">{tr('至少 12 个字符。其他设备使用同一密码。密码无法找回。')}</p>
          <div className="cloud-password-change-actions"><Button variant="ghost" type="button" disabled={busy} onClick={closePasswordChange}>{tr('取消')}</Button><Button variant="default" type="button" disabled={busy || hasConflicts || !connectionMatches} onClick={changePassword}>{tr('更新同步密码')}</Button></div>
        </>}
      </section>}
      {(configuring || saved?.profile) && <Disclosure className="context-help" title={tr('同步内容与隐私')}>
        <p className="hint">{tr('导航、设置、便笺和图片等数据用同步密码加密后，上传到所选存储。')}</p>
        <p className="hint">{tr('访问凭据加密保存在本机。隐藏密码和隐藏状态也留在本机。')}</p>
        <p className="hint">{tr('同步在浏览器后台运行。重启浏览器后，解锁即可继续。')}</p>
      </Disclosure>}
      {saved?.profile && !configuring && <Disclosure className="context-help" title={tr('旧版导航历史')}>
        <p className="hint">{tr('这里保留升级前的导航历史。其他设备请更新 Covelet 后继续同步。')}</p>
        <CloudHistory disabled={busy || demo || !available} unlocked={status.unlocked} onBusyChange={(value) => { setBusy(value); onBusyChange(value); }} />
      </Disclosure>}
    </div>
    <div className="cloud-action-feedback" role="status" aria-live={toastVisible && visibleFeedback?.tone !== 'progress' ? 'off' : 'polite'} aria-atomic="true" data-tone={visibleFeedback?.tone}>
      {visibleFeedback && <>
        {visibleFeedback.tone === 'success' ? <CheckCircle size={18} aria-hidden="true" /> : visibleFeedback.tone === 'progress' ? <ArrowsClockwise size={18} aria-hidden="true" /> : <WarningCircle size={18} aria-hidden="true" />}
        <span>{visibleFeedback.message}</span>
      </>}
    </div>
    <div className="settings-footer cloud-sync-actions">
      {downloadOrigin && <Button variant="secondary" type="button" disabled={busy || demo || !available} title={downloadOrigin} onClick={grantDownloadAccess}>{tr('授权下载域名')}</Button>}
      <Button variant="ghost" type="button" className="button quiet" disabled={busy || !loaded} onClick={localOnly}>{tr('仅在本机使用')}</Button>
      {(configuring || saved?.profile && !passwordOnlyUnlock) && <Button variant="secondary" type="button" className="button" disabled={busy || demo || !available} onClick={failedOperation === 'test' && editAfterError ? () => editConnection(true, visibleFeedback.code) : testConnection}>{recoveryLabel('test', tr('测试连接'))}</Button>}
      {configuring ? <>
        {saved?.profile && <Button variant="secondary" type="button" className="button" disabled={busy} onClick={() => { setDraft({ ...blank, ...saved.profile }); setAutoSync(saved.autoSync); setSecrets(emptySecrets); setPassword(''); setConfiguring(false); resetTest(); }}>{tr('取消修改')}</Button>}
        <Button variant="secondary" type="button" className="button" disabled={busy || demo || !available} onClick={() => saveConnection(false)}>{tr('仅保存')}</Button>
        <Button variant="default" type="submit" className="button primary" disabled={busy || demo || !available}>{tr('保存并同步')}</Button>
      </> : saved?.profile ? <>
        {status.unlocked ? <>
          <Button variant="ghost" type="button" className="button quiet" disabled={busy} onClick={() => run(async () => setSaved(await lockCloudSync()))}><LockKey size={16} />{tr("锁定")}</Button>
          <Button variant="default" type="button" className="button primary" disabled={busy || demo || !available || !connectionMatches || hasConflicts && status.phase !== 'error'} onClick={failedOperation === 'sync' && editAfterError ? () => editConnection(true, visibleFeedback.code) : syncNow}>{!(failedOperation === 'sync' && editAfterError) && <ArrowsClockwise size={16} aria-hidden="true" />}{recoveryLabel('sync', tr('立即同步'))}</Button>
        </> : <Button variant="default" type="submit" className="button primary" disabled={busy || demo || !available || !connectionMatches}>{tr('解锁')}</Button>}
      </> : null}
    </div>
  </form>;
}
