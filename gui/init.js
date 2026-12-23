// @ts-check
const plugin = require("@opencode/plugin");

const RPC_ID = "opencode-resume";

/**
 * @typedef {{ id: string, serverId: string, directory: string }} SessionRef
 * @typedef {{ sessionID: string, serverId: string, directory: string, resumable: boolean, reason?: string }} ResumeRecord
 */

module.exports = plugin.defineWindow((ctx) => {
  const Sessions = ctx.GetService("Sessions");
  const Server = ctx.GetService("Server");
  const Composer = ctx.GetService("Composer");
  const stateChanged = ctx.CreateSignal();

  /** @type {Map<string, ResumeRecord>} */
  const records = new Map();
  /** @type {Map<string, string>} Dismissed session key -> interruption reason. */
  const dismissed = new Map();
  /** @type {Map<string, Promise<void>>} */
  const syncing = new Map();
  /** @type {Map<string, number>} */
  const generations = new Map();
  /** @type {Contribution[]} */
  const contributions = [];

  function keyFor(serverId, sessionID) {
    return `${serverId}\n${sessionID}`;
  }

  function sessionKey(session) {
    return keyFor(session.serverId, session.id);
  }

  function locationKey(session) {
    return `${session.serverId}\n${session.directory}`;
  }

  function refresh() {
    stateChanged.Fire();
    for (const contribution of contributions) contribution.Refresh();
  }

  function routedSession() {
    try {
      return Sessions.Routed();
    } catch {
      return null;
    }
  }

  function allSessions() {
    try {
      return Sessions.List({ server: "*" });
    } catch {
      return [];
    }
  }

  /**
   * Composer pill props do not include serverId, so resolve through the routed
   * session and then the all-server session list. The record fallback also
   * covers a session that has just arrived from an RPC event.
   *
   * @param {string} sessionID
   * @param {string} [directory]
   * @param {string} [serverId]
   * @returns {SessionRef | null}
   */
  function resolveSession(sessionID, directory, serverId) {
    const matchesServer = (session) => !serverId || session.serverId === serverId;
    const routed = routedSession();
    if (
      routed &&
      routed.id === sessionID &&
      matchesServer(routed) &&
      (!directory || routed.directory === directory)
    ) {
      return routed;
    }

    const matches = allSessions().filter(
      (session) =>
        session.id === sessionID &&
        matchesServer(session) &&
        (!directory || session.directory === directory),
    );
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) return null;

    const recordMatches = [...records.values()].filter(
      (record) =>
        record.sessionID === sessionID &&
        matchesServer(record) &&
        (!directory || record.directory === directory),
    );
    if (recordMatches.length === 1) {
      const record = recordMatches[0];
      return {
        id: record.sessionID,
        serverId: record.serverId,
        directory: record.directory,
      };
    }
    return null;
  }

  function isResumable(session) {
    // Reading the signal version makes this callback reactive to local state
    // changes; refresh() also explicitly asks each contribution to redraw.
    stateChanged.Version();
    const key = sessionKey(session);
    return !dismissed.has(key) && records.get(key)?.resumable === true;
  }

  /**
   * @param {SessionRef} session
   * @param {boolean} resumable
   * @param {string} [reason]
   */
  function reconcileDismissal(session, resumable, reason) {
    const key = sessionKey(session);
    if (!resumable) {
      dismissed.delete(key);
    } else if (dismissed.has(key) && dismissed.get(key) !== (reason || "")) {
      // A different reason represents a later interruption, not a duplicate
      // event for the one the user dismissed.
      dismissed.delete(key);
    }
  }

  function writeRecord(session, resumable, reason) {
    reconcileDismissal(session, resumable, reason);
    records.set(sessionKey(session), {
      sessionID: session.id,
      serverId: session.serverId,
      directory: session.directory,
      resumable,
      ...(reason ? { reason } : {}),
    });
    refresh();
  }

  function dismiss(session) {
    const key = sessionKey(session);
    dismissed.set(key, records.get(key)?.reason || "");
    // Keep the server state intact; the dismissal is a UI override. A later
    // list() resync therefore cannot accidentally forget which interruption
    // the user dismissed.
    refresh();
  }

  function responseBody(response) {
    if (response.json !== undefined) return response.json;
    if (!response.text) return undefined;
    try {
      return JSON.parse(response.text);
    } catch {
      return undefined;
    }
  }

  /**
   * @param {SessionRef} session
   * @param {string} method
   * @param {any} input
   * @returns {Promise<any>}
   */
  async function callRpc(session, method, input) {
    const response = await Server.RpcAsync(RPC_ID, method, input, {
      // Never use the desktop sidecar's server implicitly: the session's own
      // server owns both the interruption state and the resume implementation.
      server: session.serverId,
      directory: session.directory,
    });
    if (!response.ok) {
      throw new Error(
        response.error ||
          `RPC ${method} failed (${response.status}): ${response.text}`,
      );
    }
    const body = responseBody(response);
    // Rune exposes the raw HTTP body. OpenCode RPC responses wrap the method
    // result in { output: ... }; accept a bare body too for older hosts.
    if (
      body &&
      typeof body === "object" &&
      Object.prototype.hasOwnProperty.call(body, "output")
    ) {
      return body.output;
    }
    return body;
  }

  /**
   * Resync one server/workspace location. list() is authoritative because RPC
   * events are live-only and are missed while a window or connection reloads.
   *
   * @param {SessionRef} session
   * @param {boolean} [force]
   * @returns {Promise<void>}
   */
  function syncLocation(session, force = false) {
    const location = locationKey(session);
    if (!force && syncing.has(location)) return syncing.get(location);

    const generation = (generations.get(location) || 0) + 1;
    generations.set(location, generation);
    const promise = (async () => {
      try {
        // An explicit empty object is required by the RPC HTTP schema.
        const output = await callRpc(session, "list", {});
        if (generations.get(location) !== generation) return;
        const entries = output?.resumable;
        if (!Array.isArray(entries)) {
          throw new Error("list() returned no resumable array");
        }

        // Replace only this location, preserving state for other servers and
        // workspaces that may still be open in the desktop. A session omitted
        // from the authoritative list is no longer resumable, so its dismissal
        // must not suppress a later interruption.
        const nextKeys = new Set();
        for (const entry of entries) {
          if (entry && typeof entry.sessionID === "string") {
            nextKeys.add(keyFor(session.serverId, entry.sessionID));
          }
        }
        for (const [key, record] of records) {
          if (
            record.serverId === session.serverId &&
            record.directory === session.directory
          ) {
            records.delete(key);
            if (!nextKeys.has(key)) dismissed.delete(key);
          }
        }
        for (const entry of entries) {
          if (!entry || typeof entry.sessionID !== "string") continue;
          const recordSession = {
            id: entry.sessionID,
            serverId: session.serverId,
            directory: session.directory,
          };
          const resumable = entry.resumable !== false;
          reconcileDismissal(recordSession, resumable, entry.reason);
          records.set(sessionKey(recordSession), {
            sessionID: entry.sessionID,
            serverId: session.serverId,
            directory: session.directory,
            resumable,
            ...(entry.reason ? { reason: entry.reason } : {}),
          });
        }
        refresh();
      } catch (error) {
        // The server may not have this plugin installed yet, or may be
        // reconnecting. Keep the last known state and retry on the next trigger.
        console.warn("[resume] list() failed", error);
      } finally {
        if (generations.get(location) === generation) syncing.delete(location);
      }
    })();
    syncing.set(location, promise);
    return promise;
  }

  function syncAll() {
    const unique = new Map();
    const routed = routedSession();
    for (const session of [routed, ...allSessions()]) {
      if (session) unique.set(locationKey(session), session);
    }
    for (const session of unique.values()) void syncLocation(session);
  }

  /** @param {SessionRef} session */
  async function doResume(session) {
    dismissed.delete(sessionKey(session));
    // Optimistically hide the affordance; a failed call is restored by list().
    writeRecord(session, false);
    try {
      const output = await callRpc(session, "resume", { sessionID: session.id });
      console.log("[resume] resume result", output);
      if (output?.ok === false) {
        console.warn("[resume] resume declined", output.reason || "unknown");
      }
    } catch (error) {
      console.warn("[resume] resume failed", error);
    } finally {
      await syncLocation(session, true);
    }
  }

  function activeComposerIsEmpty(session) {
    const routed = routedSession();
    if (
      !routed ||
      routed.id !== session.id ||
      routed.serverId !== session.serverId ||
      routed.directory !== session.directory ||
      !Composer.Active()
    ) {
      return false;
    }
    return Composer.Text().trim() === "";
  }

  const pill = ctx.AddComposerPill({
    id: "resume",
    order: 1,
    show: (props) => {
      const session = resolveSession(props.sessionId, props.directory);
      if (!session || !isResumable(session)) return undefined;
      // Rune has no supported send-button DOM patch. Show the pill for an
      // empty active composer, matching the old button's visibility rule.
      if (!activeComposerIsEmpty(session)) return undefined;
      return {
        label: "Resume",
        icon: "refresh",
        tone: "warning",
        title: "Resume the interrupted turn from where it stopped",
      };
    },
    run: (props) => {
      const session = resolveSession(props.sessionId, props.directory);
      if (session) void doResume(session);
    },
  });
  contributions.push(pill);

  const resumeCommand = ctx.AddCommand({
    id: "resume",
    title: "Resume interrupted turn",
    description: "Continue the interrupted assistant turn from where it stopped",
    keywords: "continue interrupt resume",
    section: "session",
    slash: { name: "resume" },
    requiresSession: true,
    run: () => {
      const session = routedSession();
      if (session) void doResume(session);
    },
  });
  contributions.push(resumeCommand);

  const enterCommand = ctx.AddCommand({
    id: "resume-enter",
    title: "Resume interrupted turn (Enter)",
    bind: "enter",
    hidden: true,
    editable: true,
    requiresSession: true,
    run: () => {
      const session = routedSession();
      // Returning false synchronously lets Enter reach the normal composer.
      if (!session || !Composer.Active() || !Composer.Focused()) return false;
      if (Composer.Text().trim() !== "") return false;
      if (!isResumable(session)) return false;
      void doResume(session);
      return undefined;
    },
  });
  contributions.push(enterCommand);

  const dismissCommand = ctx.AddCommand({
    id: "resume-clear",
    title: "Dismiss resume",
    description: "Stop offering to resume the interrupted turn in this session",
    keywords: "continue interrupt dismiss",
    section: "session",
    requiresSession: true,
    run: () => {
      const session = routedSession();
      if (session) dismiss(session);
    },
  });
  contributions.push(dismissCommand);

  // RPC events are live-only. Subscribe across all connected servers and use
  // the event's serverId so identical session ids on different servers cannot
  // overwrite one another's state.
  Server.OnEvent("rpc.opencode-resume.changed", { server: "*" }).Connect(
    (event) => {
      const data = event.data;
      if (!data || typeof data.sessionID !== "string") return;
      const session =
        resolveSession(data.sessionID, event.directory, event.serverId) ||
        (() => {
          const key = keyFor(event.serverId, data.sessionID);
          const previous = records.get(key);
          return {
            id: data.sessionID,
            serverId: event.serverId,
            directory: event.directory || previous?.directory || "",
          };
        })();
      if (data.resumable === false) dismissed.delete(sessionKey(session));
      writeRecord(session, data.resumable === true, data.reason);
    },
  );

  Sessions.RoutedChanged.Connect((session) => {
    refresh();
    if (session) void syncLocation(session);
  });
  Server.Connected.Connect((connected) => {
    if (connected) syncAll();
  });
  Composer.TextChanged.Connect(() => refresh());

  // Initial load: RPC events do not replay missed changes.
  syncAll();
});
