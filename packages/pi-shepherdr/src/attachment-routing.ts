import { isDeepStrictEqual } from "node:util";

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type {
  ContextAgentIdentity,
  ContextSharingService,
  SharedContextRequest,
  SharedContextResult,
} from "@lazuee/pi-agent-comms/context-sharing";

import {
  ATTACHMENT_CONTEXT_CHANGED,
  attachmentOwner,
  attachmentRoutes,
  canonicalContextIdentity,
  detachment,
  inside,
  remap,
  remapParams,
  remapResult,
} from "./attachment-protocol.js";
import type { AttachmentRoute } from "./attachment-protocol.js";
import { NOTES_UNAVAILABLE } from "./notes-discovery.js";
import {
  isContextUnavailable,
  requestContext,
  sessionContextPath,
} from "./remote/shepherdr-context.mjs";

/** Read-only continuity when a live owner disappears. Notes owns parsing. */
export class AttachmentNotes {
  private readonly getService: () => ContextSharingService | undefined;
  constructor(getService: () => ContextSharingService | undefined) {
    this.getService = getService;
  }
  private service() {
    const service = this.getService();
    if (
      !service?.exportAttachmentNotes ||
      !service.parseAttachmentNotes ||
      !service.readAttachmentNotes
    )
      throw new Error(NOTES_UNAVAILABLE);
    return {
      export: service.exportAttachmentNotes,
      parse: service.parseAttachmentNotes,
      read: service.readAttachmentNotes,
      validate: service.validateAttachmentNotes,
    };
  }
  export(ctx: ExtensionContext) {
    return this.service().export(ctx);
  }
  validate(snapshot: unknown, identity: ContextAgentIdentity) {
    const service = this.service();
    if (service.validate) return service.validate(snapshot, identity);
    this.service().read(snapshot, {
      action: "list_files_by_prefix",
      prefix: `${identity.agentName}/notes`,
    });
  }
  async verify(
    _ctx: ExtensionContext,
    snapshot: unknown,
    identity: ContextAgentIdentity,
    _alreadyShared = false
  ) {
    this.validate(snapshot, identity);
  }
  checkTransport(value: unknown) {
    if (Buffer.byteLength(JSON.stringify(value), "utf-8") > 7 * 1024 * 1024)
      throw new Error(
        "Checkpoints exceed transport limit. No attach or detach committed"
      );
  }
  canRead(request: SharedContextRequest) {
    return (
      request.namespace === "notes" &&
      ["read_file", "list_files_by_prefix", "search_contents"].includes(
        String(request.params["action"])
      )
    );
  }
  async read(
    request: SharedContextRequest,
    identity: ContextAgentIdentity,
    retained: unknown,
    detached: boolean,
    persisted: () => Promise<unknown>,
    liveError?: unknown
  ): Promise<SharedContextResult> {
    if (request.namespace !== "notes")
      throw new Error(
        "Counterpart history needs its live attached owner. Native history unchanged"
      );
    if (!this.canRead(request))
      throw new Error(
        "Read-only checkpoints. Resume the attached owner to write notes"
      );
    let snapshot = retained;
    let source = "retained-checkpoints";
    let unavailable: string | undefined;
    let savedAt: number | undefined;
    if (!detached) {
      try {
        const result = await persisted();
        if (
          !result ||
          typeof result !== "object" ||
          !("entries" in result) ||
          !("savedAt" in result) ||
          typeof result.savedAt !== "number"
        )
          throw new Error("Invalid persisted checkpoint response");
        snapshot = this.service().parse(result.entries, identity);
        ({ savedAt } = result);
        source = "persisted-owner-checkpoints";
      } catch (error) {
        unavailable = String(error);
      }
    }
    if (
      !snapshot ||
      typeof snapshot !== "object" ||
      !("timestamp" in snapshot) ||
      typeof snapshot.timestamp !== "number"
    )
      throw new Error("Invalid retained checkpoint timestamp");
    const details = {
      source,
      read_only: true,
      captured_at: `${new Date(snapshot.timestamp).toISOString().slice(0, 16)}Z`,
      ...(savedAt === undefined
        ? {}
        : { saved_at: `${new Date(savedAt).toISOString().slice(0, 16)}Z` }),
      ...(detached
        ? { detached: true }
        : {
            live_unavailable: String(liveError),
            ...(unavailable
              ? { persisted_unavailable: unavailable, stale: true }
              : {}),
          }),
    };
    const warning = `Read-only checkpoints captured ${details.captured_at}.${
      detached
        ? " Counterpart detached."
        : unavailable
          ? " Live owner and saved updates unavailable. May be stale; resume the counterpart for current notes."
          : " Live owner unavailable."
    }`;
    const result = this.service().read(snapshot, request.params, {
      read_only: true,
      captured_at: details.captured_at,
      ...(savedAt === undefined ? {} : { saved_at: details.saved_at }),
      warning,
    });
    if (
      !result.details.codexHistoryNotes ||
      typeof result.details.codexHistoryNotes !== "object" ||
      !("warning" in result.details.codexHistoryNotes) ||
      result.details.codexHistoryNotes["warning"] !== warning
    )
      throw new Error("Update Notes to read retained attached checkpoints");
    return {
      ...result,
      details: {
        ...result.details,
        codexHistoryNotes: { ...result.details.codexHistoryNotes, ...details },
      },
    };
  }
}

/** Routes counterpart aliases and preserves read-only checkpoint recovery policy. */
export class AttachmentRouting {
  private readonly getService: () => ContextSharingService | undefined;
  private readonly notes: AttachmentNotes;
  constructor(
    getService: () => ContextSharingService | undefined,
    notes: AttachmentNotes
  ) {
    this.getService = getService;
    this.notes = notes;
  }
  private async forwardOrReadNotes(options: {
    native: ContextAgentIdentity;
    expectedNative: Parameters<typeof canonicalContextIdentity>[0];
    counterpart: ContextAgentIdentity;
    alias: string;
    request: SharedContextRequest;
    detachedNotes: unknown;
    retainedNotes: unknown;
    forwardLive: (next: SharedContextRequest) => Promise<SharedContextResult>;
    readPersisted: () => Promise<unknown>;
    signal?: AbortSignal | undefined;
  }): Promise<SharedContextResult> {
    if (
      !isDeepStrictEqual(
        options.native,
        canonicalContextIdentity(options.expectedNative)
      )
    )
      throw new Error(ATTACHMENT_CONTEXT_CHANGED);
    const next: SharedContextRequest = {
      ...options.request,
      sessionId: options.counterpart.sessionId,
      agentName: remap(
        options.request.agentName,
        options.alias,
        options.counterpart.agentName
      ),
      params: remapParams(
        options.request.params,
        options.alias,
        options.counterpart.agentName
      ),
    };
    let result: SharedContextResult;
    if (options.detachedNotes) {
      result = await this.notes.read(
        next,
        options.counterpart,
        options.detachedNotes,
        true,
        async () => undefined
      );
    } else {
      try {
        result = await options.forwardLive(next);
      } catch (error) {
        options.signal?.throwIfAborted();
        if (!this.notes.canRead(next) || !isContextUnavailable(error))
          throw error;
        result = await this.notes.read(
          next,
          options.counterpart,
          options.retainedNotes,
          false,
          options.readPersisted,
          error
        );
      }
    }
    return remapResult(result, options.counterpart.agentName, options.alias);
  }
  async route(
    ctx: ExtensionContext,
    request: SharedContextRequest,
    visited: string[],
    send: (route: AttachmentRoute, request: unknown) => Promise<unknown>,
    signal?: AbortSignal
  ): Promise<SharedContextResult | undefined> {
    const native = this.getService()?.describe(ctx);
    if (!native || request.sessionId !== native.sessionId) return undefined;
    const child = attachmentRoutes(ctx).find(
      (route) =>
        route.phase === "ready" &&
        route.plan.context &&
        (inside(request.agentName, route.plan.context.alias) ||
          request.agentName === `/${route.plan.targetSessionId}`)
    );
    if (child?.plan.context) {
      const link = child.plan.context;
      return this.forwardOrReadNotes({
        native,
        expectedNative: link.controller,
        counterpart: link.target,
        alias:
          request.agentName === `/${child.plan.targetSessionId}`
            ? request.agentName
            : link.alias,
        request,
        detachedNotes: child.detached?.context,
        retainedNotes: link.targetNotes,
        forwardLive: (next) =>
          send(child, {
            operation: "context",
            request: next,
            visited,
          }) as Promise<SharedContextResult>,
        readPersisted: () =>
          send(child, {
            operation: "attachment-persisted-notes",
            identity: link.target,
          }),
        signal,
      });
    }
    const owner = attachmentOwner(ctx);
    const link = owner?.context;
    if (
      owner &&
      link &&
      (inside(request.agentName, link.controllerAlias) ||
        request.agentName === `/${owner.controllerSessionId}`)
    ) {
      return this.forwardOrReadNotes({
        native,
        expectedNative: link.target,
        counterpart: link.controller,
        alias:
          request.agentName === `/${owner.controllerSessionId}`
            ? request.agentName
            : link.controllerAlias,
        request,
        detachedNotes: detachment(ctx, owner)?.context,
        retainedNotes: link.controllerNotes,
        forwardLive: (next) =>
          requestContext(
            owner.upstream,
            { operation: "context", request: next, visited },
            signal
          ) as Promise<SharedContextResult>,
        readPersisted: () =>
          requestContext(
            link.controllerFile
              ? sessionContextPath(link.controllerFile)
              : owner.upstream,
            {
              operation: "attachment-persisted-notes",
              identity: link.controller,
            },
            signal
          ),
        signal,
      });
    }
    return undefined;
  }
}
