/** Desktop Session RPCs backed by the Direct Chat owner. */
import type {
  ModelCatalog, SessionAttachmentRequest, SessionAttachmentValue, SessionCancelRequest, SessionCancelValue,
  SessionCreateRequest, SessionCreateValue,
  SessionControlFrame,
  SessionEventFrame, SessionEventsPage, SessionFollowFrame, SessionFollowRequest, SessionListRequest, SessionListValue,
  SessionForkRequest, SessionForkValue,
  SessionObserveEventRequest,
  SessionOpenWorkspacePathRequest, SessionOpenWorkspacePathValue,
  SessionPageRequest, SessionProjectionFrame, SessionProjectionsRequest, SessionProjectionsValue,
  SessionPromptRequest, SessionPromptValue,
  SessionRenameRequest, SessionRenameValue,
  SessionSearchRequest, SessionSearchValue,
  SessionSelectModelRequest, SessionSelectModelValue, SessionState, SessionStateRequest,
  SessionUpdateQueueRequest, SessionUpdateQueueValue,
  SessionWaitRequest, SessionWaitValue, SessionWorkspacePathApplication,
  SkillListRequest, SkillListValue,
} from '@tzs/api-session-controller/types'
import { sessionPromptSource } from '@tzs/api-session-controller'
import { TYPERT as sessionDescriptors } from '@tzs/api-session-controller/typert'
import type {
  WorkspaceCreateRequest, WorkspaceCreateValue, WorkspaceFollowFrame, WorkspaceValue,
} from '@tzs/api-workspace-controller/types'
import { TYPERT as workspaceDescriptors } from '@tzs/api-workspace-controller/typert'
import { TYPERT as uploadDescriptors } from '@tzs/client-file-upload/typert'
import type { EncodedFileUploadRequest, FileUploadValue } from '@tzs/client-file-upload/types'
import type { Agent } from '@tzs/agent'
import type { CommandDescriptor, CommandExecution, CommandSubmitAttachment } from '@tzs/commands/types'
import { TYPERT as commandDescriptors } from '@tzs/commands/typert'
import type { Context } from '@tzs/cordis'
import type { FileReferenceCandidate } from '@tzs/file-reference/types'
import { TypertRemoteService } from '@tzs/typert-protocol'
import { validateTypertManifest } from '@tzs/typert-loader'
import type { DirectChatService } from './direct-chat.ts'

const SERVICE = 'desktopSessionRpc'
const WORKSPACE_SERVICE = 'desktopWorkspaceRpc'
const FILE_UPLOAD_SERVICE = 'desktopFileUploadsRpc'
const FILE_REFERENCE_SERVICE = 'desktopFileReferencesRpc'
const SKILL_SERVICE = 'desktopSessionSkillsRpc'
const COMMAND_SERVICE = 'desktopSessionCommandsRpc'
const METHODS = new Set([
  'list', 'create', 'rename', 'cancel', 'selectModel', 'modelCatalog',
  'events', 'page', 'observeEvent', 'projections', 'observeProjections', 'follow', 'state', 'observeState', 'wait', 'attachment',
  'prompt', 'updateQueue', 'control', 'search', 'initializeDefaultModel',
  'canOpenWorkspacePath', 'openWorkspacePath', 'workspacePathApplications',
  'fork',
])

class DesktopSessionRpc extends TypertRemoteService {
  constructor(ctx: Context, private readonly sessions: DirectChatService) {
    super(ctx, SERVICE, { namespace: 'session' })
  }

  list(_request: SessionListRequest, signal: AbortSignal): SessionListValue {
    return { items: this.sessions.listSessionMetadata(signal) }
  }

  async create(request: SessionCreateRequest): Promise<SessionCreateValue> {
    return { sessionId: await this.sessions.createRpcSession(request) }
  }

  fork(request: SessionForkRequest): Promise<SessionForkValue> {
    return this.sessions.rpcFork(request)
  }

  cancel(request: SessionCancelRequest): Promise<SessionCancelValue> {
    return this.sessions.cancelRpcSession(request.sessionId)
  }

  events(request: SessionPageRequest, signal: AbortSignal): Promise<SessionEventsPage> {
    return this.sessions.rpcEvents(request, signal)
  }

  page(request: SessionPageRequest, signal: AbortSignal): Promise<SessionEventsPage> {
    return this.events(request, signal)
  }

  observeEvent(request: SessionObserveEventRequest, signal: AbortSignal): AsyncIterable<SessionEventFrame> {
    return this.sessions.observeRpcEvent(request, signal)
  }

  follow(request: SessionFollowRequest, signal: AbortSignal): AsyncIterable<SessionFollowFrame> {
    return this.sessions.rpcFollow(request, signal)
  }

  state(request: SessionStateRequest, signal: AbortSignal): Promise<SessionState> {
    return this.sessions.rpcState(request, signal)
  }

  observeState(request: SessionStateRequest, signal: AbortSignal): AsyncIterable<SessionState> {
    return this.sessions.observeRpcState(request, signal)
  }

  control(signal: AbortSignal): AsyncIterable<SessionControlFrame> {
    return this.sessions.rpcControl(signal, id => this.ctx.remoteAccess.allows({ kind: 'session', id }))
  }

  search(request: SessionSearchRequest, signal: AbortSignal): Promise<SessionSearchValue> {
    return this.sessions.rpcSearch(request, signal, id => this.ctx.remoteAccess.allows({ kind: 'session', id }))
  }

  wait(request: SessionWaitRequest, signal: AbortSignal): Promise<SessionWaitValue> {
    return this.sessions.waitRpcSession(request, signal)
  }

  attachment(request: SessionAttachmentRequest): Promise<SessionAttachmentValue> {
    return this.sessions.rpcAttachment(request)
  }

  prompt(request: SessionPromptRequest, signal: AbortSignal): Promise<SessionPromptValue> {
    signal.throwIfAborted()
    return this.sessions.rpcPrompt(request, sessionPromptSource(request, this.ctx.invocation), signal)
  }

  updateQueue(request: SessionUpdateQueueRequest): Promise<SessionUpdateQueueValue> {
    return this.sessions.rpcUpdateQueue(request)
  }

  projections(request: SessionProjectionsRequest, signal: AbortSignal): Promise<SessionProjectionsValue> {
    return this.sessions.rpcProjections(request, signal)
  }

  observeProjections(request: SessionProjectionsRequest, signal: AbortSignal): AsyncIterable<SessionProjectionFrame> {
    return this.sessions.observeRpcProjections(request, signal)
  }

  modelCatalog(): Promise<ModelCatalog> {
    return this.sessions.rpcModelCatalog()
  }

  initializeDefaultModel(): void {
    this.sessions.initializeRpcDefaultModel()
  }

  canOpenWorkspacePath(): boolean {
    return this.sessions.canOpenRpcWorkspacePath()
  }

  openWorkspacePath(request: SessionOpenWorkspacePathRequest, signal: AbortSignal): Promise<SessionOpenWorkspacePathValue> {
    return this.sessions.rpcOpenWorkspacePath(request, signal)
  }

  workspacePathApplications(request: { readonly path: string }, signal: AbortSignal): Promise<readonly SessionWorkspacePathApplication[]> {
    return this.sessions.rpcWorkspacePathApplications(request.path, signal)
  }

  selectModel(request: SessionSelectModelRequest): Promise<SessionSelectModelValue> {
    return this.sessions.selectRpcModel(request)
  }

  rename(request: SessionRenameRequest): Promise<SessionRenameValue> {
    return this.sessions.renameSession(request.sessionId, request.title)
  }
}

class DesktopWorkspaceRpc extends TypertRemoteService {
  constructor(ctx: Context, private readonly sessions: DirectChatService) {
    super(ctx, WORKSPACE_SERVICE, { namespace: 'workspace' })
  }

  create(request: WorkspaceCreateRequest): Promise<WorkspaceCreateValue> {
    return this.sessions.registerRpcWorkspace(request.path)
  }

  initializeDefault(signal: AbortSignal): Promise<WorkspaceValue | undefined> {
    return this.sessions.initializeRpcDefaultWorkspace(signal)
  }

  follow(signal: AbortSignal): AsyncIterable<WorkspaceFollowFrame> {
    return this.sessions.rpcWorkspaceFollow(signal)
  }
}

class DesktopFileUploadsRpc extends TypertRemoteService {
  constructor(ctx: Context, private readonly sessions: DirectChatService) {
    super(ctx, FILE_UPLOAD_SERVICE, { namespace: 'fileUploads' })
  }

  upload(agent: Agent, request: EncodedFileUploadRequest, signal: AbortSignal): Promise<FileUploadValue> {
    return this.sessions.rpcEncodedFileUpload(agent, request, signal)
  }
}

class DesktopFileReferencesRpc extends TypertRemoteService {
  constructor(ctx: Context, private readonly sessions: DirectChatService) {
    super(ctx, FILE_REFERENCE_SERVICE, { namespace: 'fileReferences' })
  }

  list(agent: Agent, query: string, signal: AbortSignal): Promise<FileReferenceCandidate[]> {
    return this.sessions.rpcFileReferences(agent, query, signal)
  }
}

class DesktopSessionSkillsRpc extends TypertRemoteService {
  constructor(ctx: Context, private readonly sessions: DirectChatService) {
    super(ctx, SKILL_SERVICE, { namespace: 'skills' })
  }

  list(request: SkillListRequest, signal: AbortSignal): Promise<SkillListValue> {
    return this.sessions.rpcSkills(request, signal)
  }
}

class DesktopSessionCommandsRpc extends TypertRemoteService {
  constructor(ctx: Context, private readonly sessions: DirectChatService) {
    super(ctx, COMMAND_SERVICE, { namespace: 'commands' })
  }

  list(agent: Agent): Promise<readonly CommandDescriptor[]> {
    return this.sessions.rpcCommandList(agent)
  }

  execute(
    agent: Agent, line: string, submittedAttachments: readonly CommandSubmitAttachment[], signal: AbortSignal,
  ): Promise<CommandExecution | undefined> {
    return this.sessions.rpcCommandExecute(agent, line, submittedAttachments, signal)
  }
}

export async function mountDesktopSessionRpc(ctx: Context, sessions: DirectChatService): Promise<void> {
  const origin = validateTypertManifest('@tzs/api-session-controller', sessionDescriptors)
  const invocations = origin.invocations
    .filter(entry => entry.service === 'sessionController' && entry.namespace === 'session' && METHODS.has(entry.method))
    .map(entry => ({ ...entry, service: SERVICE }))
  if (invocations.length !== METHODS.size) throw new Error('Desktop Session descriptor set is incomplete')

  for (const [namespace, nativeService, service] of [
    ['fileReferences', 'sessionFileReferences', FILE_REFERENCE_SERVICE],
    ['skills', 'sessionSkillCatalog', SKILL_SERVICE],
  ] as const) {
    const descriptor = origin.invocations.find(entry =>
      entry.namespace === namespace && entry.service === nativeService && entry.method === 'list',
    )
    if (descriptor === undefined) throw new Error(`Desktop ${namespace} list descriptor is missing`)
    invocations.push({ ...descriptor, service })
  }
  if (invocations.length !== origin.invocations.length) throw new Error('Desktop Session controller descriptors are incomplete')

  // `follow` carries the baseline the Client Workspace model needs before it
  // reports `phase: 'ready'`; without it the page never restores or creates a
  // Session (`packages/client/ui-workspace/src/client/navigation.ts`).
  const workspaceInvocations = validateTypertManifest('@tzs/api-workspace-controller', workspaceDescriptors).invocations
  for (const method of ['create', 'initializeDefault', 'follow'] as const) {
    const descriptor = workspaceInvocations.find(entry =>
      entry.service === 'workspaceController' && entry.namespace === 'workspace' && entry.method === method,
    )
    if (descriptor === undefined) throw new Error(`Desktop Workspace ${method} descriptor is missing`)
    invocations.push({ ...descriptor, service: WORKSPACE_SERVICE })
  }
  const upload = validateTypertManifest('@tzs/client-file-upload', uploadDescriptors).invocations
    .find(entry => entry.service === 'fileUploads' && entry.namespace === 'fileUploads' && entry.method === 'upload')
  if (upload === undefined) throw new Error('Desktop file upload descriptor is missing')
  invocations.push({ ...upload, service: FILE_UPLOAD_SERVICE })

  // The gateway owns the transport, but the Direct Chat owner has the live
  // command registry. Reuse the native descriptors, including its Session lookup
  // and authorization, rather than exporting the gateway's separate registry.
  const commandInvocations = validateTypertManifest('@tzs/commands', commandDescriptors).invocations
  for (const method of ['list', 'execute'] as const) {
    const descriptor = commandInvocations.find(entry =>
      entry.service === 'commands' && entry.namespace === 'commands' && entry.method === method,
    )
    if (descriptor === undefined) throw new Error(`Desktop commands ${method} descriptor is missing`)
    invocations.push({ ...descriptor, service: COMMAND_SERVICE })
  }

  await ctx.plugin({
    name: 'desktop-session-rpc',
    inject: ['typert', 'remoteAccess'],
    apply(scope) {
      new DesktopSessionRpc(scope, sessions)
      new DesktopWorkspaceRpc(scope, sessions)
      new DesktopFileUploadsRpc(scope, sessions)
      new DesktopFileReferencesRpc(scope, sessions)
      new DesktopSessionSkillsRpc(scope, sessions)
      new DesktopSessionCommandsRpc(scope, sessions)
      scope.typert.lookups.configure('agent', id => sessions.resolveRpcAgent(id))
      scope.typert.register({
        package: '@tzs/desktop-host', face: 'host', schemas: [],
        model: { services: [], events: [], objects: [] }, invocations,
      })
    },
  }).await()
}
