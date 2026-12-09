import { suspendRefresh } from '../collaboration/admission';
import { normalizeError } from '../../bridge/client';
import { parseSourceOrganization, parseSourceRules, sameSourceToken, type SourceCommands, type SourceConfig, type SourceCounts, type SourceEvent, type SourcePage, type SourceRules, type SourceScanOptions, type SourceToken } from '../../bridge/sourceImport';
import { parseDropPreflight, type DropPreflight } from '../../bridge/dragDrop';
import type { AppError } from '../../bridge/types';
import type { ActiveProject } from '../project/useProjectLifecycle';
import { MediaImportController, type ImportItem } from './imports';
import { builtinPlans, ImportPlanStore } from './importPlans';
import { splitPatterns } from './importRules';
export type SourceState = 'idle' | 'choosing' | 'scanning' | 'preview' | 'importing' | 'paused' | 'finished' | 'cancelled' | 'failed';
export interface DroppedLayoutReview { projectId: string; runtimeNonce: string; targetFolderId: string | null; layoutRevision: number }
const emptyCounts = (): SourceCounts => ({ checked: 0, candidates: 0, skipped: 0, duplicateSkipped: 0, issues: 0, selectedBytes: 0 });
/** One preview owns the media reservation until its native capability is released. */
export class SourceImportController {
  state: SourceState = 'idle';
  open = false;
  config: SourceConfig;
  counts = emptyCounts();
  page: SourcePage | null = null;
  pageOffset = 0;
  items: (ImportItem & {
    index: number;
  })[] = [];
  error: AppError | null = null;
  picking = false;
  loadingPage = false;
  /** A dropped initial scan conflicted; Task 3 must verify and review the current target. */
  get droppedLayoutConflict() { return this.dropLayoutConflict; }
  get droppedReviewToken() { return this.workflow; }
  readonly plans = new ImportPlanStore();
  presetId = '';
  returnFocus:HTMLElement|null=null;
  form={include:'',exclude:'',strip:''};
  private syncForm(){this.form={include:this.config.rules.include.join('\n'),exclude:this.config.rules.exclude.join('\n'),strip:this.config.organization.stripComponents.join('; ')};}
  configureText(field:'include'|'exclude'|'strip',text:string){const pending=this.configurePlan(field==='strip'?{organization:{...this.config.organization,stripComponents:splitPatterns(text)}}:{rules:{...this.config.rules,[field]:splitPatterns(text)}});this.form={...this.form,[field]:text};this.notify();return pending;}
  private token: SourceToken | null = null;
  private acknowledged = false;
  private generation = 0;
  private workflow = 0;
  private layoutEpoch = 0;
  private scanEpoch = 0;
  private dropWorkflow = false;
  private quickZip = false;
  private staleDropPlacement = false;
  private dropLayoutConflict = false;
  private constrainedLayout: SourceScanOptions | null = null;
  private scanLayout: SourceScanOptions | null = null;
  private pageGeneration = 0;
  private disposed = false;
  private releasing: Promise<boolean> | null = null;
  private releaseFailed = false;
  private retiredTokens = new Map<string, SourceToken>();
  private reserved = false;
  private running = false;
  private startsPending = 0;
  private offset = 0;
  private ownedBatch: ImportItem[] | null = null;
  private batchCompletion = Promise.resolve();
  private version = 0;
  private listeners = new Set<() => void>();
  private unsubscribers: (() => void)[];
  constructor(private owner: ActiveProject, private imports: MediaImportController, private api: SourceCommands) {
    this.config = { kind: 'folder', paths: [], rules: structuredClone(this.plans.last.rules), organization: {...structuredClone(this.plans.last.organization),targetFolderId:null} };
    this.syncForm();
    this.unsubscribers = [imports.subscribe(() => {
        this.unreserve();
        this.notify();
      }), owner.store.subscribe(() => {
        if (owner.store.editingDisabled)
          void this.cancel();
      })];
    if (owner.lifecycle)
      this.unsubscribers.push(owner.lifecycle.subscribe(() => {
        if (owner.lifecycle.admissionClosed)
          void this.cancel();
      }));
  }
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  getVersion = () => this.version;
  private notify() {
    this.version++;
    this.listeners.forEach(f => f());
  }
  get busy() {
    return ['choosing', 'scanning', 'preview', 'importing', 'paused'].includes(this.state) || this.releasePending || this.startsPending > 0;
  }
  get releasePending() {
    return this.releaseFailed || !!this.releasing || this.retiredTokens.size > 0;
  }
  get scanStartPending() { return this.startsPending > 0; }
  /**
   * Call only after a successful, non-superseded organization refresh for this
   * project and session, and explicit user review of the selected target.
   * Pass the reviewed identity, target, and layout revision; a changed owner or
   * target cannot be acknowledged, and the next scan checks that exact revision.
   */
  acknowledgeDroppedLayoutReview(review: DroppedLayoutReview): boolean {
    if (this.disposed || this.owner.store.editingDisabled || this.owner.lifecycle?.admissionClosed || !this.open || !this.droppedLayoutConflict || this.staleDroppedPublication ||
        review.projectId !== this.owner.store.snapshot.document.projectId || review.runtimeNonce !== this.owner.collaboration?.runtimeNonce ||
        review.targetFolderId !== this.config.organization.targetFolderId || !Number.isSafeInteger(review.layoutRevision) || review.layoutRevision < 0) return false;
    this.constrainedLayout = { runtimeNonce: review.runtimeNonce, expectedLayoutRevision: review.layoutRevision };
    this.staleDropPlacement = false;
    this.layoutEpoch++;
    this.dropLayoutConflict = false;
    this.notify();
    return true;
  }
  get ownsCurrentBatch() {
    return !!this.ownedBatch && this.imports.items === this.ownedBatch;
  }
  get failures() {
    const failures = this.imports.failures(this.items);
    if (this.dropWorkflow && failures.some(item => item.state === 'failed' && item.error?.code === 'RevisionConflict' && item.error.message === 'Organization layout changed' && (item.error.details as {catalogCommitted?: unknown} | undefined)?.catalogCommitted !== true)) this.staleDropPlacement = true;
    return failures;
  }
  private isStaleDroppedPublication(item: ImportItem) {
    const details = item.error?.details as {catalogCommitted?: unknown} | undefined;
    return this.dropWorkflow && this.staleDropPlacement && item.state === 'failed' && item.failureId !== undefined && details?.catalogCommitted !== true;
  }
  get staleDroppedPublication() { return this.failures.some(item => this.isStaleDroppedPublication(item)); }
  get canRetry() {
    const failures = this.failures;
    return this.pendingAcknowledgements.length > 0 || failures.some(item => !this.isStaleDroppedPublication(item)) ||
      (this.state === 'paused' && failures.length === 0);
  }
  get pendingAcknowledgements() {
    return this.imports.pendingAcknowledgements;
  }
  get blockingEditError() {
    const own = new Set(this.failures.map(f => f.failureId));
    const error = this.owner.queue.unresolvedFailures.find(f => !own.has(f.id))?.error;
    if (!error) return null;
    return error.message === 'Empty or duplicate category name' ? '类别名称为空或重复，请修改或放弃下方失败的类别编辑' : error.message;
  }
  get successCount() {
    this.imports.failures(this.items);
    return this.items.filter(i => ['success', 'accepted'].includes(i.state)).length;
  }
  get canImport() {
    return this.state === 'preview' && this.acknowledged && !this.loadingPage && !this.droppedLayoutConflict && this.counts.candidates > 0 && !this.releasePending;
  }
  private valid(g: number) {
    return !this.disposed && g === this.generation && !this.owner.store.editingDisabled && !this.owner.lifecycle?.admissionClosed;
  }
  private reserve() {
    if (this.reserved)
      return true;
    this.reserved = this.imports.reserve(this);
    return this.reserved;
  }
  private unreserve() {
    // Shared recovery controls can finish this workflow's publication/release
    // outside retry(). Reconcile ownership on those notifications, but retain it
    // throughout active configuration and until the native batch has settled.
    if (this.reserved && !this.busy && !this.imports.busy && !this.token && !this.failures.length && !this.pendingAcknowledgements.length) {
      this.reserved = false;
      this.imports.unreserve(this);
    }
  }
  begin(kind: SourceConfig['kind'], targetFolderId:string|null=null,returnFocus?:HTMLElement|null) {
    return this.beginWithLayout(kind, targetFolderId, returnFocus);
  }
  private beginWithLayout(kind: SourceConfig['kind'], targetFolderId:string|null,returnFocus?:HTMLElement|null, layout?: SourceScanOptions, paths: string[] = []) {
    if (this.disposed || this.busy || this.failures.length || this.pendingAcknowledgements.length || this.owner.collaboration?.canImportMedia === false || !this.reserve())
      return false;
    this.returnFocus=returnFocus??(document.activeElement instanceof HTMLElement?document.activeElement:null);
    this.generation++;
    this.workflow++;
    this.layoutEpoch++;
    this.dropWorkflow = !!layout;
    this.quickZip = false;
    this.staleDropPlacement = false;
    this.config = { kind, paths: [...paths], rules: structuredClone(this.plans.last.rules), organization: {...structuredClone(this.plans.last.organization),targetFolderId} };
    this.presetId='';
    this.syncForm();
    this.state = 'choosing';
    this.open = true;
    this.counts = emptyCounts();
    this.page = null;
    this.items = [];
    this.offset = 0;
    this.error = null;
    this.dropLayoutConflict = false;
    this.constrainedLayout = layout ?? null;
    this.scanLayout = null;
    this.notify();
    return true;
  }

  beginQuickZip(path: string): boolean {
    if (!this.beginWithLayout('zip', null, null, undefined, [path])) return false;
    const plan = builtinPlans.find(preset => preset.id === 'generic-flat')!;
    this.config = { kind: 'zip', paths: [path], rules: structuredClone(plan.rules),
      organization: { ...structuredClone(plan.organization), targetFolderId: null } };
    this.syncForm();
    this.quickZip = true;
    this.open = false;
    void this.scanWith();
    return true;
  }

  private startQuickImport() {
    if (!this.quickZip || !this.acknowledged || this.state !== 'preview') return;
    if (this.counts.candidates > 0) {
      void this.importAll();
      return;
    }
    this.state = 'failed';
    this.error = { code: 'InvalidInput', message: 'ZIP 中没有可导入的音频', retryable: true };
    void this.release().then(() => { this.unreserve(); this.notify(); });
  }
  /** Bind every scan in this workflow to the frozen or explicitly reviewed layout. */
  beginDropped(value: DropPreflight, returnFocus?: HTMLElement | null): boolean {
    const drop = parseDropPreflight(value);
    if (drop.kind === 'audio' || drop.session.projectId !== this.owner.store.snapshot.document.projectId ||
        drop.session.runtimeNonce !== this.owner.collaboration?.runtimeNonce)
      throw new Error('项目或拖放来源已变化，请重新拖入');
    const generation = this.generation + 1;
    const layout = { runtimeNonce: drop.session.runtimeNonce, expectedLayoutRevision: drop.target.layoutRevision };
    if (!this.beginWithLayout(drop.kind, drop.target.folderId, returnFocus, layout, drop.paths)) return false;
    if (!this.valid(generation)) { if (this.owner.store.editingDisabled || this.owner.lifecycle?.admissionClosed) void this.cancel(); return true; }
    if (this.valid(generation)) void this.scanWith(layout);
    return true;
  }
  async choose(picker: () => Promise<string | string[] | null>) {
    if (!['choosing', 'preview', 'failed'].includes(this.state) || this.picking)
      return;
    const g = this.generation;
    this.picking = true;
    this.notify();
    try {
      const paths = await picker();
      if (!this.valid(g) || !paths)
        return;
      await this.invalidate();
      this.config = { ...this.config, paths: Array.isArray(paths) ? paths : [paths] };
    }
    catch (e) {
      this.error = normalizeError(e);
    }
    finally {
      this.picking = false;
      this.notify();
    }
  }
  configure(rules:SourceRules){return this.configurePlan({rules});}
  async applyPreset(id:string){const preset=this.plans.presets.find(p=>p.id===id);if(!preset)return;await this.configurePlan({rules:preset.rules,organization:{...preset.organization,targetFolderId:this.config.organization.targetFolderId}});this.presetId=id;this.notify();}
  async configurePlan(patch:Partial<Pick<SourceConfig,'rules'|'organization'>>){
    if(this.disposed||['importing','paused'].includes(this.state))return;
    const next={...this.config,...structuredClone(patch)};
    // Generic discovery cannot carry dormant manifest tokens. Change both fields together.
    if(patch.rules?.mode==='generic'&&this.config.rules.mode!=='generic'&&!patch.organization)next.organization={...next.organization,template:'{source}/{relativeDir}'};
    if(this.constrainedLayout && next.organization.targetFolderId !== this.config.organization.targetFolderId){this.constrainedLayout=null;this.dropLayoutConflict=true;this.layoutEpoch++;}
    this.config=next;this.presetId='';this.syncForm();await this.invalidate();
  }
  private async invalidate() {
    this.generation++;
    this.pageGeneration++;
    this.acknowledged = false;
    this.state = 'choosing';
    this.page = null;
    this.counts = emptyCounts();
    this.error = null;
    this.notify();
    await this.release();
    this.notify();
  }
  private async release(): Promise<boolean> {
    if (this.releasing)
      return this.releasing;
    const token = this.token;
    this.releasing = (async () => {
      if (token) {
        try {
          await this.api.release(token);
          if (this.token && sameSourceToken(this.token, token))
            this.token = null;
          this.releaseFailed = false;
        }
        catch (e) {
          this.releaseFailed = true;
          this.error = normalizeError(e);
          return false;
        }
      }
      return this.retryRetired();
    })().finally(() => {
      this.releasing = null;
      this.notify();
    });
    return this.releasing;
  }
  async retryRelease() {
    const ok = await (this.releaseFailed || this.releasing ? this.release() : this.retryRetired());
    if (ok) {
      this.error = null;
      this.unreserve();
    }
    this.notify();
  }
  async scan() {
    if (this.droppedLayoutConflict) return;
    this.quickZip = false;
    return this.scanWith(this.constrainedLayout ?? undefined);
  }
  private async scanWith(options?: SourceScanOptions) {
    if (this.disposed || this.picking || this.startsPending > 0 || this.failures.length || this.pendingAcknowledgements.length || ['importing', 'paused', 'scanning'].includes(this.state))
      return;
    const workflow = this.workflow, projectId = this.owner.store.snapshot.document.projectId;
    let epoch = this.layoutEpoch;
    let g = this.generation;
    try {
      parseSourceRules(this.config.rules);
      parseSourceOrganization(this.config.organization,this.config.rules.mode);
      if (!this.config.paths.length)
        throw new Error('请选择音频来源');
      if (!this.reserve())
        return;
      if (!await this.release())
        return;
      if (!this.valid(g))
        return;
      epoch = this.layoutEpoch;
      g = ++this.generation;
      this.acknowledged = false;
      this.error = null;
      this.page = null;
      this.offset = 0;
      this.items = [];
      this.counts = emptyCounts();
      this.scanLayout = options ?? null;
      this.scanEpoch = epoch;
      this.state = 'scanning';
      if (!this.quickZip) this.plans.remember(this.config);
      this.notify();
      if (!this.valid(g)) return;
      if (options) this.startsPending++;
      try {
        const token = await this.api.start(projectId, structuredClone(this.config), e => this.receive(g, e, options, workflow, epoch, projectId), options);
        if (!this.valid(g) || !['scanning', 'preview'].includes(this.state)) {
          await this.releaseRetired(token);
          return;
        }
        if (this.token && !sameSourceToken(this.token, token)) {
          await this.releaseRetired(token);
          throw new Error('扫描令牌不匹配');
        }
        this.token = token;
        this.acknowledged = true;
        this.completeConstrainedScan();
        this.startQuickImport();
        this.notify();
      }
      finally {
        if (options) this.startsPending--;
        this.unreserve();
        this.notify();
      }
    }
    catch (e) {
      const error = normalizeError(e);
      if (options && !this.valid(g) && this.isDroppedLayoutConflict(error) && this.isCurrentDroppedWorkflow(workflow, epoch, projectId, options)) {
        this.failDroppedLayout(error);
        return;
      }
      if (this.valid(g)) {
        this.error = error;
        if (options && this.isDroppedLayoutConflict(this.error)) {
          this.dropLayoutConflict = true;
          this.constrainedLayout = null;
        }
        this.state = 'failed';
        await this.release();
        this.unreserve();
        this.notify();
      }
    }
  }
  private async releaseRetired(token: SourceToken) {
    // A late start acknowledgement belongs to its own generation, never to
    // the currently displayed preview. Keep its exact token on failure.
    this.retiredTokens.set(token.taskId, token);
    try {
      await this.api.release(token);
      this.retiredTokens.delete(token.taskId);
      return true;
    }
    catch (e) {
      this.error = normalizeError(e);
      return false;
    }
    finally {
      if (!this.disposed)
        this.notify();
    }
  }
  private async retryRetired() {
    for (const token of [...this.retiredTokens.values()]) {
      if (!await this.releaseRetired(token))
        return false;
    }
    return true;
  }
  private isDroppedLayoutConflict(error: AppError) {
    return (error.details as {droppedLayoutConflict?: unknown} | undefined)?.droppedLayoutConflict === true;
  }
  private completeConstrainedScan() {
    // A successful newer preview supersedes old asynchronous scan failures, but
    // retains its layout constraint for every later rescan in this workflow.
    if (this.scanLayout && this.scanLayout === this.constrainedLayout && this.scanEpoch === this.layoutEpoch && this.state === 'preview' && this.acknowledged && this.page && !this.loadingPage) this.layoutEpoch++;
  }
  private isCurrentDroppedWorkflow(workflow: number, epoch: number, projectId: string, options: SourceScanOptions) {
    return !this.disposed && this.open && this.workflow === workflow && this.layoutEpoch === epoch && !this.owner.store.editingDisabled && !this.owner.lifecycle?.admissionClosed &&
      this.owner.store.snapshot.document.projectId === projectId && this.owner.collaboration?.runtimeNonce === options.runtimeNonce;
  }
  private failDroppedLayout(error: AppError) {
    // A stale initial result can arrive after a configuration edit. Retire any
    // current preview too; only a verified review may release this gate.
    this.generation++;
    this.pageGeneration++;
    this.acknowledged = false;
    this.loadingPage = false;
    this.page = null;
    this.counts = emptyCounts();
    this.error = error;
    this.dropLayoutConflict = true;
    this.constrainedLayout = null;
    this.state = 'failed';
    void this.release().then(() => { this.unreserve(); this.notify(); });
    this.notify();
  }
  private receive(g: number, event: SourceEvent, options: SourceScanOptions | undefined, workflow: number, epoch: number, projectId: string) {
    if (event.token.projectId !== this.owner.store.snapshot.document.projectId || (this.owner.collaboration && event.token.runtimeNonce !== this.owner.collaboration.runtimeNonce))
      return;
    if (options && !this.valid(g) && event.type === 'failed' && this.isDroppedLayoutConflict(event.error) && this.isCurrentDroppedWorkflow(workflow, epoch, projectId, options)) {
      this.failDroppedLayout(event.error);
      return;
    }
    if (!this.valid(g) || !['scanning', 'preview'].includes(this.state)) return;
    if (this.state === 'preview' && event.type === 'progress')
      return;
    if (this.token && !sameSourceToken(this.token, event.token))
      return;
    this.token ??= event.token;
    if (event.type === 'failed') {
      this.error = event.error;
      if (options && this.isDroppedLayoutConflict(event.error)) { this.dropLayoutConflict = true; this.constrainedLayout = null; }
      this.state = event.error.code === 'Cancelled' ? 'cancelled' : 'failed';
      void this.release().then(() => {
        this.unreserve();
      });
    }
    else {
      this.counts = event.counts;
      if (event.type === 'result') {
        this.state = 'preview';
        if (this.quickZip) this.startQuickImport();
        else void this.loadPage(0);
      }
    }
    this.notify();
  }
  async loadPage(offset: number) {
    if (!this.token || this.state !== 'preview')
      return;
    const token = this.token, g = this.generation, p = ++this.pageGeneration;
    this.loadingPage = true;
    this.notify();
    try {
      const page = await this.api.page(token, offset, 50);
      if (this.valid(g) && p === this.pageGeneration) {
        this.page = page;
        this.pageOffset = offset;
      }
    }
    catch (e) {
      if (this.valid(g) && p === this.pageGeneration) {
        const error = normalizeError(e);
        if (this.isDroppedLayoutConflict(error)) { this.failDroppedLayout(error); return; }
        this.error = error;
        this.state = 'failed';
      }
    }
    finally {
      if (p === this.pageGeneration) {
        this.loadingPage = false;
        this.completeConstrainedScan();
        this.notify();
      }
    }
  }
  async importAll() {
    if (!this.canImport)
      return;
    this.state = 'importing';
    this.open = false;
    this.notify();
    await this.advance();
  }
  private async advance() {
    if (this.running || !this.token || this.state !== 'importing')
      return;
    this.running = true;
    const g = this.generation, token = this.token;
    let resume: (() => void) | undefined;
    try {
      resume = await suspendRefresh(this.owner.lifecycle);
      while (this.offset < this.counts.candidates && this.valid(g) && this.state === 'importing') {
        if (this.owner.queue.unresolvedFailures.length || this.pendingAcknowledgements.length) {
          this.state = 'paused';
          break;
        }
        // Keep native/visible pages bounded while retaining the existing 256-item batch lifecycle.
        const candidates: SourcePage['candidates'] = [];
        // Publish the first audio early so it is available while the rest imports.
        const size = Math.min(this.quickZip && this.offset === 0 ? 1 : 256, this.counts.candidates - this.offset);
        while (candidates.length < size) {
          const page = await this.api.page(token, this.offset + candidates.length, Math.min(50, size - candidates.length));
          if (!this.valid(g) || this.state !== 'importing') return;
          if (!page.candidates.length) throw new Error('扫描预览已失效，请重新扫描');
          candidates.push(...page.candidates);
        }
        const page = { candidates };
        if (!this.valid(g) || this.state !== 'importing')
          return;
        // Other edits and release acknowledgements may settle while paging.
        if (this.owner.queue.unresolvedFailures.length || this.pendingAcknowledgements.length) {
          this.state = 'paused';
          break;
        }
        if (!page.candidates.length)
          throw new Error('扫描预览已失效，请重新扫描');
        const indices = page.candidates.map(c => c.index);
        const starting = this.imports.start(page.candidates.map(c => c.displayName), undefined, this, receive => this.api.batch(token, indices, receive));
        // start installs the run synchronously; preserve the exact ledger items
        // before an early native event or start acknowledgement can settle it.
        this.ownedBatch = this.imports.items;
        this.items.push(...this.imports.items.map((item, i) => Object.assign(item, { index: indices[i] })));
        this.offset += indices.length;
        this.batchCompletion = this.imports.completed();
        this.notify();
        void starting;
        await this.batchCompletion;
        if (!this.valid(g) || this.state !== 'importing')
          return;
        if (this.owner.queue.unresolvedFailures.length || this.pendingAcknowledgements.length) {
          this.state = 'paused';
          break;
        }
        if (this.imports.error)
          throw this.imports.error;
      }
      if (this.valid(g) && this.state === 'importing') {
        this.state = 'finished';
        await this.release();
        this.unreserve();
      }
    }
    catch (e) {
      if (this.valid(g)) {
        this.error = normalizeError(e);
        if (this.isDroppedLayoutConflict(this.error)) { this.dropLayoutConflict = true; this.constrainedLayout = null; }
        this.state = 'failed';
        await this.release();
        this.unreserve();
      }
    }
    finally {
      resume?.();
      this.running = false;
      this.notify();
    }
  }
  async retry() {
    if (this.disposed || this.owner.store.editingDisabled)
      return;
    try {
      // One stale placement proves every uncommitted prepared item from this
      // scan carries the same obsolete layout; committed adoptions remain retryable.
      const retryable = this.failures.filter(item => !this.isStaleDroppedPublication(item));
      await this.imports.retry(retryable);
      this.error = null;
      if (this.state === 'paused' && !this.owner.queue.unresolvedFailures.length && !this.pendingAcknowledgements.length) {
        this.state = 'importing';
        void this.advance();
      }
      else
        this.unreserve();
    }
    catch (e) {
      this.error = normalizeError(e);
    }
    this.notify();
  }
  async cancel() {
    if (this.state === 'idle' || this.state === 'cancelled')
      return;
    this.generation++;
    this.workflow++;
    this.layoutEpoch++;
    this.pageGeneration++;
    this.loadingPage = false;
    this.state = 'cancelled';
    this.open = false;
    this.dropLayoutConflict = false;
    this.constrainedLayout = null;
    this.scanLayout = null;
    this.imports.cancel();
    this.notify();
    await this.release();
    this.unreserve();
    this.notify();
  }
  async end() {
    await this.cancel();
    try {
      await this.batchCompletion;
      const reviewRequired = this.staleDroppedPublication;
      await this.imports.discard(this.items, this.batchCompletion);
      this.error = null;
      await this.release();
      this.unreserve();
      if (reviewRequired) {
        this.dropLayoutConflict = true;
        this.state = 'failed';
        this.error = { code: 'RevisionConflict', message: '已导入的音频保留，请刷新目录并核对目标后重新扫描', retryable: false };
      }
    }
    catch (e) {
      this.error = normalizeError(e);
    }
    this.notify();
  }
  dismiss() {
    if (!this.busy && !this.failures.length && !this.pendingAcknowledgements.length) {
      this.unreserve();
      if (this.reserved) return;
      this.state = 'idle';
      this.notify();
    }
  }
  show() {
    this.returnFocus=document.activeElement instanceof HTMLElement?document.activeElement:null;
    this.open = true;
    this.notify();
  }
  dispose() {
    void this.cancel();
    this.disposed = true;
    this.generation++;
    this.unsubscribers.forEach(f => f());
    this.listeners.clear();
  }
}
