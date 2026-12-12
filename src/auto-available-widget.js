/**
 * WxCC Headless Widget: Auto-Available on Login + Exclusive Channel Mode  (v1.9)
 * -----------------------------------------------------------------------------
 * 1. AUTO-AVAILABLE ON LOGIN (channel chosen per agent)
 *    Reads the channels assigned to the agent (from $STORE.agent.channelsStatesMap,
 *    $STORE.agent.channels counts, or the relogin snapshot) and makes the
 *    highest-priority assigned channel Available. Default priority:
 *        telephony (voice) > chat > email > social > customMessaging
 *    - Agent with only chat      -> chat (+ customMessaging if assigned, see 3)
 *    - Agent with voice + others -> voice
 *    Runs once per login session; a browser reload does not override an agent
 *    who deliberately went Idle.
 *
 * 2. EXCLUSIVE CHANNEL MODE
 *    When a channel becomes Available, every channel outside its group that is
 *    Available is set to Idle. Only one channel (group) is active at a time.
 *
 * 3. LINKED CHANNELS (default: chat + customMessaging)
 *    Channels in one group move together: enabling chat also makes custom
 *    messaging Available (and vice versa); with linkIdleState=true, turning chat
 *    Idle also turns custom messaging Idle.
 *
 * CUSTOM MESSAGING NOTE
 *    The public SDK method stateChangeV2 (@wxcc-desktop/sdk 3.0.1) validates
 *    channelType against telephony|chat|email|social only. For customMessaging
 *    the widget calls the Desktop's internal AQM service (the same call the
 *    Desktop's own channel toggle makes). This is undocumented: test in UAT and
 *    re-test after Desktop/SDK upgrades. Disable with useInternalApiForCustomMessaging=false.
 */
import { Desktop } from "@wxcc-desktop/sdk";

const logger = Desktop.logger.createLogger("auto-available-widget");
const SDK_CHANNELS = ["telephony", "chat", "email", "social"];   // accepted by public stateChangeV2
const ALL_CHANNELS = [...SDK_CHANNELS, "customMessaging"];

const DEFAULTS = {
  autoAvailableOnLogin: true,
  loginPriority: ["telephony", "chat", "email", "social", "customMessaging"],
  exclusiveChannelMode: true,
  managedChannels: ALL_CHANNELS,
  linkedChannelGroups: [["chat", "customMessaging"]],
  linkIdleState: true,
  idleAuxCodeId: "",
  loginDelayMs: 5000,
  useInternalApiForCustomMessaging: true,
  freshLoginWindowMs: 120000       // without a session id, only auto-available within 2 min of login
};

const norm = (c) => {
  const s = String(c || "").trim();
  const l = s.toLowerCase();
  if (l === "voice" || l === "telephony") return "telephony";
  if (l === "custommessaging" || l === "custom_messaging") return "customMessaging";
  return l;
};
const isAvailable = (s) => String(s || "").toLowerCase() === "available";
// Only a real "Idle" means the channel was switched off. "Engaged" (handling a
// contact), wrap-up etc. are NOT idle and must not cascade to linked channels.
const isIdle = (s) => String(s || "").toLowerCase() === "idle";
const toList = (v) =>
  (Array.isArray(v) ? v : String(v || "").split(",")).map(norm).filter(Boolean);
const toBool = (v, d) =>
  v === undefined || v === null || v === "" ? d : v === true || String(v).toLowerCase() === "true";
const parseMaybeJson = (v) => {
  if (typeof v !== "string") return v;
  try { return JSON.parse(v); } catch (_) { return v; }
};

class AutoAvailableWidget extends HTMLElement {
  constructor() {
    super();
    this.channelState = {};        // { telephony: "Available" | "Idle" | ... }
    this.assigned = new Set();     // channels assigned to this agent
    this.queue = Promise.resolve();
    this.channelModeSupported = true;
    this._channelsStatesMap = null;
    this._channels = null;
  }

  /* ---- reactive layout bindings: $STORE.agent.channelsStatesMap / channels ---- */
  set channelsStatesMap(v) {
    this._channelsStatesMap = parseMaybeJson(v);
    this.seedFromStatesMap(this._channelsStatesMap, false);
  }
  get channelsStatesMap() { return this._channelsStatesMap; }
  set channels(v) {
    this._channels = parseMaybeJson(v);
    this.seedFromCounts(this._channels);
  }
  get channels() { return this._channels; }

  get cfg() {
    const p = (k) => (this[k] !== undefined ? this[k] : this.getAttribute(k));
    const managed = toList(p("managedChannels") || DEFAULTS.managedChannels).filter((c) => ALL_CHANNELS.includes(c));
    let groups = parseMaybeJson(p("linkedChannelGroups"));
    if (!Array.isArray(groups)) groups = DEFAULTS.linkedChannelGroups;
    return {
      autoAvailableOnLogin: toBool(p("autoAvailableOnLogin"), DEFAULTS.autoAvailableOnLogin),
      loginPriority: toList(p("loginPriority") || DEFAULTS.loginPriority),
      exclusiveChannelMode: toBool(p("exclusiveChannelMode"), DEFAULTS.exclusiveChannelMode),
      managedChannels: managed.length ? managed : DEFAULTS.managedChannels,
      linkedChannelGroups: groups.map(toList).filter((g) => g.length > 1),
      linkIdleState: toBool(p("linkIdleState"), DEFAULTS.linkIdleState),
      idleAuxCodeId: p("idleAuxCodeId") || DEFAULTS.idleAuxCodeId,
      loginDelayMs: Number(p("loginDelayMs")) || DEFAULTS.loginDelayMs,
      useInternalApiForCustomMessaging: toBool(p("useInternalApiForCustomMessaging"), DEFAULTS.useInternalApiForCustomMessaging),
      freshLoginWindowMs: Number(p("freshLoginWindowMs")) || DEFAULTS.freshLoginWindowMs
    };
  }

  async connectedCallback() {
    AutoAvailableWidget.live = this;
    try {
      // SDK 3.x requires widgetName/widgetProvider, otherwise init throws
      await Desktop.config.init({ widgetName: "auto-available-widget", widgetProvider: "Simcomm" });
      logger.info("init ok, config=" + JSON.stringify(this.cfg));
      this.registerListeners();
      this._reconcileTimer = setInterval(() => this.reconcileLinked("periodic"), 10000);
      this.waitForStationLogin().then(() => this.scheduleLoginAvailable());
    } catch (e) {
      logger.error("init failed: " + (e?.message || e));
    }
  }

  disconnectedCallback() {
    this.disposed = true;
    (this._subs || []).forEach(([ev, fn]) => {
      try { Desktop.agentStateInfo.removeEventListener(ev, fn); } catch (_) {}
    });
    this._subs = [];
    clearTimeout(this._burstTimer);
    clearInterval(this._reconcileTimer);
  }

  /* Authoritative per-channel state: the Desktop's own $STORE map (bound in the
     layout) wins over the widget's local view, which can be stale when a
     request races with an incoming contact right after login. */
  liveEntry(c) {
    const m = this._channelsStatesMap;
    return m && typeof m === "object" ? m[c] : undefined;
  }
  liveState(c) {
    // newest wins: $STORE entry vs. the last channel event this widget received
    const e = this.liveEntry(c);
    const storeTs = e ? Number(e.stateChangeTimestamp) || 0 : -1;
    const evtTs = (this._evtTs && this._evtTs[c]) || 0;
    if (e && e.agentState && storeTs >= evtTs) return e.agentState;
    return this.channelState[c] !== undefined ? this.channelState[c] : e && e.agentState;
  }

  /* Safety net for linked channels (chat + customMessaging): if one member is
     Available and another has been Idle for a few seconds (not pending idle),
     bring it back. Covers requests that were rejected or overtaken by a contact
     arriving at the same moment. */
  reconcileLinked(reason) {
    if (this.disposed || !this.channelModeSupported) return;
    const cfg = this.cfg;
    const assigned = this.assignedChannels();
    cfg.linkedChannelGroups.forEach((group) => {
      const members = group.filter((c) => assigned.includes(c));
      if (members.length < 2) return;
      const anyAvailable = members.some((c) => isAvailable(this.liveState(c)));
      if (!anyAvailable) return;
      const lagging = members.filter((c) => {
        const e = this.liveEntry(c) || {};
        const ts = Number(e.stateChangeTimestamp) || 0;
        // only channels parked on the login / channel-switch code; never RONA or
        // a code the agent picked (Lunch, Meeting, ...)
        const aux = e.auxCodeId;
        const resyncable = !aux || aux === this.cfg.idleAuxCodeId || aux === this.defaultIdleCodeId();
        return isIdle(this.liveState(c)) && resyncable && !e.pendingIdle && (!ts || Date.now() - ts > 4000);
      });
      if (!lagging.length) return;
      this.enqueue(async () => {
        if (await this.changeState(lagging, "Available", "0", "Linked channel resync"))
          logger.info(`reconcile (${reason}): ${members.join("+")} linked -> Available ${lagging.join(",")}`);
      });
    });
  }

  on(ev, fn) {
    (this._subs = this._subs || []).push([ev, fn]);
    Desktop.agentStateInfo.addEventListener(ev, fn);
  }

  /* Widget can load before the station-login modal is completed. Wait until the
     agent session exists so the auto-available call is not wasted. */
  waitForStationLogin(timeoutMs = 30 * 60 * 1000) {
    const start = Date.now();
    return new Promise((resolve) => {
      const check = () => {
        if (this.disposed) return;
        const info = this.loginInfo();
        if (info.loggedIn) { logger.info(`station login detected (${info.reason}), key=${info.key}`); return resolve(); }
        if (Date.now() - start > timeoutMs) { logger.warn("station login not detected, giving up auto-available"); return; }
        setTimeout(check, 1000);
      };
      check();
    });
  }

  /* Login detection must not depend on load order. When the team layout is not
     in the browser cache (first login after a layout upload, new browser,
     cleared cache) the Desktop shows its default layout until station login
     completes and only then loads this widget, so the StationLogin event and
     agentSessionId are never seen. The $STORE channel map, the relogin status
     and the per-channel timestamps are available in both cases. */
  loginInfo() {
    const d = Desktop.agentStateInfo.latestData || {};
    const map = this._channelsStatesMap && typeof this._channelsStatesMap === "object" ? this._channelsStatesMap : null;
    const entries = map ? Object.values(map).filter(Boolean) : [];
    const ts = entries.map((v) => Number(v.stateChangeTimestamp) || 0).concat(this._loginTs || 0);
    const newestTs = Math.max(0, ...ts);
    let reason = "";
    if (d.agentSessionId) reason = "session";
    else if (this.loginSeen) reason = "login-event";
    else if (entries.length) reason = "store-channel-map";
    else if (String(d.status || "") === "LoggedIn") reason = "relogin-status";
    // Login timestamp: from the login events if seen, else the idle-code change
    // time in the store (all channels share it right after a station login).
    const idleTs = entries.map((v) => Number(v.lastIdleCodeChangeTimestamp) || Number(v.stateChangeTimestamp) || 0);
    const loginTs = this._loginTs || Math.max(0, ...idleTs);
    // A team switch is a new station login that can keep the same session id,
    // so the key always carries the login timestamp too.
    const key = `${d.agentSessionId || "nosession"}-${loginTs || newestTs || 0}`;
    return { loggedIn: !!reason, reason, key, newestTs };
  }

  /* ------------------------- channel discovery ------------------------- */
  seedFromStatesMap(map, overwriteState) {
    if (!map || typeof map !== "object") return;
    Object.entries(map).forEach(([ch, v]) => {
      const c = norm(ch);
      this.assigned.add(c);
      if (overwriteState || this.channelState[c] === undefined) this.channelState[c] = v?.agentState;
    });
  }
  seedFromCounts(counts) {
    if (!counts || typeof counts !== "object") return;
    const m = { voiceCount: "telephony", telephonyCount: "telephony", chatCount: "chat", emailCount: "email",
                socialCount: "social", customMessagingCount: "customMessaging" };
    Object.entries(counts).forEach(([k, n]) => { if (m[k] && Number(n) > 0) this.assigned.add(m[k]); });
  }
  seedFromChannelsMap(map) {
    if (!map || typeof map !== "object") return;
    Object.entries(map).forEach(([ch, ids]) => { if (!Array.isArray(ids) || ids.length) this.assigned.add(norm(ch)); });
  }
  assignedChannels() {
    // re-read live bindings each time (layout may have updated them)
    this.seedFromStatesMap(this._channelsStatesMap, false);
    this.seedFromCounts(this._channels);
    return [...this.assigned];
  }

  groupOf(ch) {
    const g = this.cfg.linkedChannelGroups.find((grp) => grp.includes(ch));
    return g ? g : [ch];
  }

  /* ------------------------------ listeners ------------------------------ */
  registerListeners() {
    this.on("eAgentChannelStateChanged", (msg) => {
      const d = msg?.data || {};
      const ch = norm(d.channelType);
      const st = d.agentChannelStateDetail?.agentState;
      if (!ch) return;
      (this._evtTs = this._evtTs || {})[ch] = Number(d.agentChannelStateDetail?.stateChangeTimestamp) || Date.now();
      if (d.isAgentLogin) {
        const ts = Number(d.agentChannelStateDetail?.stateChangeTimestamp) || Date.now();
        const isNewLogin = !this._loginTs || ts - this._loginTs > 2000;
        this.loginSeen = true;
        if (isNewLogin) {
          if (this._loginTs) {
            logger.info("new station login detected (team switch / re-login), re-arming auto-available");
            this.assigned = new Set();          // new team may have a different multimedia profile
            this.channelState = {};             // forget the previous team's channel states
          }
          this._loginTs = ts;
          clearTimeout(this._reloginTimer);
          // wait for all per-channel login events and the $STORE update, then schedule
          this._reloginTimer = setTimeout(() => { if (!this.disposed) this.scheduleLoginAvailable(); }, 1500);
        }
      }
      const prev = this.channelState[ch];
      this.channelState[ch] = st;
      this.assigned.add(ch);
      if (prev === st) return;
      logger.info(`channel ${ch}: ${prev} -> ${st} (by ${d.changedByName || d.changedBy || "agent"})`);
      if (isAvailable(st)) {
        this.queueAvailableBurst(ch);
        if (prev !== undefined && !isIdle(prev)) setTimeout(() => this.reconcileLinked(`${ch} back to Available`), 5000);
      }
      // cascade only a real switch-off (Available -> Idle). Engaged/EngagedOther/
      // Reserved -> Idle is the platform settling after a contact, not the agent.
      else if (isIdle(st) && isAvailable(prev)) this.onChannelIdle(ch);
    });

    const seed = (msg) => {
      const data = msg?.data || {};
      this.seedFromChannelsMap(data.channelsMap);
      this.seedFromStatesMap(data.agentChannelStateDetailMap, true);
      logger.info("relogin snapshot: assigned=" + this.assignedChannels().join(",") + " states=" + JSON.stringify(this.channelState));
      const avail = Object.keys(this.channelState).filter((c) => isAvailable(this.channelState[c]));
      if (avail.length > 1) {
        const keep = this.cfg.loginPriority.find((c) => avail.includes(c)) || avail[0];
        this.onChannelAvailable(keep);
      }
    };
    this.on("updated", (msg) => {
      const list = Array.isArray(msg) ? msg : [msg];
      list.forEach((u) => {
        if (!u || (u.name !== "teamId" && u.name !== "agentSessionId")) return;
        if (u.oldValue && u.oldValue !== u.value) {
          logger.info(`${u.name} changed (${u.oldValue} -> ${u.value}), re-arming auto-available`);
          this.assigned = new Set();
          this.channelState = {};
          this._loginTs = 0;
          clearTimeout(this._reloginTimer);
          this._reloginTimer = setTimeout(() => { if (!this.disposed) this.scheduleLoginAvailable(); }, 2000);
        }
      });
    });
    this.on("eAgentChannelReloginSuccess", seed);
    this.on("eAgentReloginSuccess", seed);
  }

  /* One "Apply" in the Desktop selector can turn on several channels in a single
     request; the server then sends one event per channel within a few ms.
     Collect them and keep only the highest-priority channel (voice first). */
  queueAvailableBurst(ch) {
    (this._burst = this._burst || new Set()).add(ch);
    clearTimeout(this._burstTimer);
    this._burstTimer = setTimeout(() => {
      // A channel that went Available and was immediately offered a contact is
      // now Reserved/Engaged - it still counts. Only drop channels that went Idle.
      const burst = [...this._burst].filter((c) => !isIdle(this.liveState(c)));
      this._burst = new Set();
      if (!burst.length) return;
      const pr = this.cfg.loginPriority;
      const rank = (c) => (pr.indexOf(c) === -1 ? 99 : pr.indexOf(c));
      const winner = burst.sort((a, b) => rank(a) - rank(b))[0];
      if (burst.length > 1) logger.info(`burst Available ${burst.join(",")} -> keeping ${winner}`);
      this.onChannelAvailable(winner);
    }, 300);   // Apply-button bursts arrive within ~50 ms; keep the window short
  }

  /* ------------------------- 1. auto-available ------------------------- */
  scheduleLoginAvailable() {
    const cfg = this.cfg;
    if (!cfg.autoAvailableOnLogin) return;
    const info = this.loginInfo();
    const flag = `wxcc-auto-available:${info.key || "unknown"}`;
    try { if (sessionStorage.getItem(flag)) { logger.info("auto-available already done for this login"); return; } } catch (_) {}
    // Without a session id, only act on a fresh login (idle state set recently).
    // Protects an agent who went Idle on purpose and reloads the page later.
    if (!Desktop.agentStateInfo.latestData?.agentSessionId && info.newestTs &&
        Date.now() - info.newestTs > cfg.freshLoginWindowMs) {
      logger.info(`last state change ${Math.round((Date.now() - info.newestTs) / 1000)}s ago, not a fresh login - skipping auto-available`);
      return;
    }
    // One timer per login, shared by all widget instances (the Desktop may
    // re-render the layout around station login and destroy an instance).
    window.__wxccAutoAvailable = window.__wxccAutoAvailable || {};
    if (window.__wxccAutoAvailable[flag]) { logger.info("auto-available already scheduled for this login"); return; }
    window.__wxccAutoAvailable[flag] = true;
    logger.info(`auto-available scheduled in ${cfg.loginDelayMs} ms`);

    setTimeout(() => {
      const inst = AutoAvailableWidget.live && !AutoAvailableWidget.live.disposed ? AutoAvailableWidget.live : this;
      inst.enqueue(async () => {
        inst.seedFromStatesMap(inst._channelsStatesMap, false);
        const anyAvailable = Object.values(inst.channelState).some(isAvailable);
        if (anyAvailable) logger.info("already Available on a channel, skipping auto-available");
        else await inst.makeLoginChannelAvailable(inst.cfg);
        try { sessionStorage.setItem(flag, "1"); } catch (_) {}
      });
    }, cfg.loginDelayMs);
  }

  async makeLoginChannelAvailable(cfg) {
    const assigned = this.assignedChannels();
    let candidates = cfg.loginPriority.filter((c) => assigned.includes(c));
    if (!candidates.length) {
      logger.warn("could not detect assigned channels; trying login priority order");
      candidates = cfg.loginPriority;
    }
    logger.info("assigned=" + (assigned.join(",") || "unknown") + " candidates=" + candidates.join(","));

    if (!cfg.exclusiveChannelMode) {
      // non-exclusive: everything assigned goes Available
      const ok = await this.changeState(candidates, "Available", "0", "Auto-available on login");
      if (!ok) await this.wholeAgentFallback();
      return;
    }

    for (const ch of candidates) {
      const group = this.groupOf(ch).filter((c) => c === ch || assigned.includes(c));
      const ok = await this.changeState(group, "Available", "0", "Auto-available on login");
      if (ok) { logger.info("login: Available on " + group.join(",")); return; }
      logger.warn(`login: ${ch} rejected, trying next channel`);
    }
    await this.wholeAgentFallback();
  }

  async wholeAgentFallback() {
    try {
      this.channelModeSupported = false;
      await Desktop.agentStateInfo.stateChange({ state: "Available", auxCodeIdArray: "0" });
      logger.warn("login: channel-level change failed, used whole-agent Available. Exclusive mode disabled.");
    } catch (e) {
      logger.error("login: whole-agent Available also failed: " + (e?.message || e));
    }
  }

  /* --------------------- 2 + 3. exclusive & linked --------------------- */
  onChannelAvailable(ch) {
    const cfg = this.cfg;
    if (!this.channelModeSupported || !cfg.managedChannels.includes(ch)) return;
    this.enqueue(async () => {
      if (isIdle(this.liveState(ch))) return;   // switched off again in the meantime
      const assigned = this.assignedChannels();
      const group = this.groupOf(ch);

      // linked: bring the rest of the group up
      // only bring up channels that are really Idle (or unknown); never override
      // platform-driven states such as Engaged / EngagedOther / Reserved / WrapUp
      const bringUp = group.filter((c) => c !== ch && assigned.includes(c) &&
        (this.liveState(c) === undefined || isIdle(this.liveState(c))));
      // exclusive: take everything outside the group down
      const takeDown = cfg.exclusiveChannelMode
        ? cfg.managedChannels.filter((c) => !group.includes(c) && isAvailable(this.liveState(c)))
        : [];

      if (takeDown.length) {
        const aux = this.resolveIdleCode(cfg);
        if (!aux) logger.error("no idle code found, cannot switch channels off");
        else if (await this.changeState(takeDown, "Idle", aux, `Exclusive channel mode: ${ch} active`))
          logger.info(`exclusive: ${ch} active -> Idle ${takeDown.join(",")}`);
      }
      if (bringUp.length && await this.changeState(bringUp, "Available", "0", `Linked with ${ch}`))
        logger.info(`linked: ${ch} Available -> Available ${bringUp.join(",")}`);
    });
  }

  onChannelIdle(ch) {
    const cfg = this.cfg;
    if (!this.channelModeSupported || !cfg.linkIdleState) return;
    this.enqueue(async () => {
      if (!isIdle(this.channelState[ch])) return;   // came back / now engaged
      // any non-idle linked channel (Available, EngagedOther, Engaged -> pending idle)
      const down = this.groupOf(ch).filter((c) => c !== ch && this.channelState[c] !== undefined && !isIdle(this.channelState[c]));
      if (!down.length) return;
      const aux = this.channelStateAux(ch) || this.resolveIdleCode(cfg);
      if (aux && await this.changeState(down, "Idle", aux, `Linked with ${ch}`))
        logger.info(`linked: ${ch} Idle -> Idle ${down.join(",")}`);
    });
  }

  channelStateAux(ch) {
    const v = this._channelsStatesMap?.[ch];
    return v?.auxCodeId && v.auxCodeId !== "0" ? v.auxCodeId : null;
  }

  /* --------------------------- state calls --------------------------- */
  async changeState(channels, state, auxCodeId, reason) {
    const pub = channels.filter((c) => SDK_CHANNELS.includes(c));
    const internal = channels.filter((c) => !SDK_CHANNELS.includes(c));
    let ok = true;

    if (pub.length) {
      try {
        await Desktop.agentStateInfo.stateChangeV2({ channelType: pub, state, auxCodeId, reason });
        pub.forEach((c) => (this.channelState[c] = state));
      } catch (e) {
        ok = false;
        logger.error(`stateChangeV2 ${state} ${pub.join(",")} failed: ${e?.message || e}`);
      }
    }
    if (internal.length) {
      const done = await this.internalStateChange(internal, state, auxCodeId, reason);
      // no optimistic update here: the request can be accepted yet overtaken by
      // a contact arriving at the same time; the channel event sets the state
      if (!done) logger.warn(`${channels.join(",")}: ${state} request for ${internal.join(",")} not confirmed`);
      else if (!pub.length) ok = false;   // only fail the call if nothing else changed
    }
    return ok;
  }

  async internalStateChange(channels, state, auxCodeId, reason) {
    if (!this.cfg.useInternalApiForCustomMessaging) {
      logger.warn(`skipping ${channels.join(",")}: useInternalApiForCustomMessaging=false`);
      return false;
    }
    const svc = Desktop.agentStateInfo?.SERVICE?.aqm?.agent;
    if (!svc?.stateChangeV2) {
      logger.warn(`internal state API not available in this Desktop/SDK build; cannot change ${channels.join(",")}`);
      return false;
    }
    try {
      await svc.stateChangeV2({ data: { channelType: channels, state, auxCodeId, reason } });
      return true;
    } catch (e) {
      logger.error(`internal stateChangeV2 ${state} ${channels.join(",")} failed: ${e?.message || e}`);
      return false;
    }
  }

  defaultIdleCodeId() {
    const codes = Desktop.agentStateInfo.latestData?.idleCodes || [];
    return (codes.find((c) => c.isDefault && !c.isSystem) || {}).id;
  }

  resolveIdleCode(cfg) {
    if (cfg.idleAuxCodeId) return cfg.idleAuxCodeId;
    const codes = Desktop.agentStateInfo.latestData?.idleCodes || [];
    const def = codes.find((c) => c.isDefault && !c.isSystem) || codes.find((c) => !c.isSystem);
    return def?.id;
  }

  enqueue(fn) {
    this.queue = this.queue.then(fn).catch((e) => logger.error("queue: " + (e?.message || e)));
    return this.queue;
  }
}

if (!customElements.get("auto-available-widget")) {
  customElements.define("auto-available-widget", AutoAvailableWidget);
}
