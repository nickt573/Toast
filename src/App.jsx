
import { useState, useEffect, useRef } from "react";
import { check } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";
import { askUser, AskHost } from "./askUser";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { loggedInvoke, logError } from "./logger";
import { once, whileAsking } from "./once";
import { saveOpenEdits } from "./openEdits";
import { togoLock } from "./togoLock";
import { BusyOverlay, WaitOverlay, whileWaiting } from "./UIUtils";
import { IS_MOBILE } from "./platform";
import { useMobileRootBack } from "./mobile/backStack";
import { setHintToast } from "./mobile/hints";
import "./App.css";

import Toast from "./Toast";
import Homepage, { flushDeckTime, HeaderStudyTimer } from "./Homepage";
import "./Plans/Plans.css";
import "./Decks/Decks.css";
import "./Notebooks/Notebooks.css";
import { NavSlotContext } from "./NavSlots";
import "./Stats/Stats.css";
import Plans from "./Plans/Plans";
import Decks from "./Decks/Decks";
import Notebooks from "./Notebooks/Notebooks";
import Stats from "./Stats/Stats";
import ToGo, { useTogoProgress, togoProgressNote } from "./ToGo/ToGo";
import { importStoredDeckCats } from "./Plans/PlanUtils";
import { getAutoRefresh, rolloverUntil, fmtDate } from "./daySettings";
import HowTo, { HELP_PAGES } from "./HowTo";
import TabIcon from "./mobile/TabIcon";

const ROLLOVER_WARN_DAYS = 30;

const TABS = [
  { key: "home",      label: "Home" },
  { key: "plans",     label: "Plans" },
  { key: "decks",     label: "Decks" },
  { key: "notebooks", label: "Notebooks" },
  { key: "stats",     label: "Stats" },
  { key: "togo",      label: "Toast to Go" },
];

export default function App() {
  const [menu, setMenu] = useState("home");
  const [toast, setToast] = useState({ message: "", type: "info" });
  const [initialDeck, setInitialDeck] = useState(null);
  const [initialNotebook, setInitialNotebook] = useState(null);
  const [initialPageId, setInitialPageId] = useState(null);
  const [returnTo, setReturnTo] = useState(null);
  const [homeReturnContext, setHomeReturnContext] = useState(null);
  const [plansReturnContext, setPlansReturnContext] = useState(null);
  const [statsReturnContext, setStatsReturnContext] = useState(null);
  const [homeSignal, setHomeSignal] = useState(0);
  const [refreshDayCount, setRefreshDayCount] = useState(0);
  const [dateReady, setDateReady] = useState(false);
  // A push run from here, either "close" or "now"
  const [pushing, setPushing] = useState(null);
  const pushProgress = useTogoProgress(!!pushing);
  const pushChecked = useRef(false);
  const [updating, setUpdating] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [helpPage, setHelpPage] = useState(0);
  const [firstLaunch, setFirstLaunch] = useState(false);
  const [homePlanId, setHomePlanId] = useState(null);
  const [navLeft, setNavLeft] = useState(null);
  const [navTitle, setNavTitle] = useState(null);
  const [navRight, setNavRight] = useState(null);
  const dateChecked = useRef(false);
  useMobileRootBack(() => {
    if (menu === "home") return false;
    navigate("home");
    return true;
  });

  function openHelp() {
    setHelpPage(0);
    setHelpOpen(true);
  }

  // Each toast gets its full time, and problems stay up long enough to read
  const toastTimer = useRef(null);
  useEffect(() => { if (IS_MOBILE) setHintToast((m) => showToast(m)); });
  useEffect(() => { importStoredDeckCats(); }, []);
  function showToast(msg, type = "info") {
    setToast({ message: msg, type });
    clearTimeout(toastTimer.current);
    const ms = type === "error" ? 4500 : type === "warn" ? 3000 : 2000;
    toastTimer.current = setTimeout(() => setToast({ message: "", type: "info" }), ms);
  }

  const [waiting, setWaiting] = useState(null);
  const refreshDay = () => once(async () => {
    try {
      if (!(await confirmBigRollover())) return;
      const days = await whileWaiting(setWaiting, "date", () => loggedInvoke("update_date"));
      setRefreshDayCount(c => c + 1);
      showToast(days > 0 ? "Date refreshed." : "Already on today's date.");
    } catch (e) {
      logError("refreshDay", e);
      showToast("Couldn't refresh the day.", "error");
    }
  });

  // A clock set far ahead would tick every deck that many days, so check with the user first
  async function confirmBigRollover(until) {
    const days = await loggedInvoke("pending_rollover_days", { until });
    if (days <= ROLLOVER_WARN_DAYS) return true;
    return await whileAsking(() => askUser({
      title: "New Date",
      danger: true,
      text: <>The date on this {IS_MOBILE ? "phone" : "computer"} is <b className="t-count">{days.toLocaleString()} days</b> past Toast's. Moving ahead advances every deck by each of those days and can't be undone. If the date is wrong, fix it and reopen Toast. Move ahead?</>,
    })) === "yes";
  }

  function navigateToGroup(group, origin, pageId = null) {
    if (origin) setReturnTo(origin);
    if (group.group_type === "deck") {
      setInitialDeck(group);
      setInitialNotebook(null);
      setMenu("decks");
    } else if (group.group_type === "notebook") {
      setInitialNotebook(group);
      setInitialPageId(pageId);
      setInitialDeck(null);
      setMenu("notebooks");
    }
  }

  // Opening a plan directly, the mirror of navigateToGroup, so a deck can jump to the plan it
  // belongs to and the plan's Back button can walk back to that deck
  function navigateToPlan(plan, origin) {
    if (origin) setReturnTo(origin);
    setPlansReturnContext({ plan });
    setMenu("plans");
  }

  function returnToOrigin() {
    if (!returnTo) return;
    if (returnTo.homeContext)  setHomeReturnContext(returnTo.homeContext);
    if (returnTo.plansContext) setPlansReturnContext(returnTo.plansContext);
    if (returnTo.statsContext) setStatsReturnContext(returnTo.statsContext);
    if (returnTo.decksContext) setInitialDeck(returnTo.decksContext.deck);
    setMenu(returnTo.menu);
    setReturnTo(null);
  }

  // Clicking the tab you're already on backs out to that tab's own front page, and the
  // counter is what the pages watch since re-clicking wouldn't re-render anything
  // An edit that can't be saved keeps its page open, where Cancel still leaves
  async function navigate(key) {
    await flushDeckTime();
    if (!(await saveOpenEdits())) return;
    if (key === menu) setHomeSignal(c => c + 1);
    setMenu(key);
    setReturnTo(null);
    setHomeReturnContext(null);
    setPlansReturnContext(null);
    setStatsReturnContext(null);
  }

  // Check for a newer release on launch and, if the user accepts, download, verify,
  // install and relaunch, doing nothing at all in dev
  useEffect(() => {
    if (IS_MOBILE) return;
    (async () => {
      try {
        const update = await check();
        if (!update) return;
        const yes = await askUser({
          title: "Update Available",
          text: <>Toast <b>{update.version}</b> is out, and you have {update.currentVersion}. The release notes on GitHub list what changed. Data you push from the new version can't be pulled on an older one. Update?</>,
        });
        if (yes !== "yes") return;
        await saveOpenEdits();
        setUpdating(true);
        await update.downloadAndInstall();
        await saveOpenEdits();
        await relaunch();
      } catch (e) {
        logError("updater", e);
        setUpdating((on) => { if (on) showToast("The update didn't download. Toast will offer it again next time.", "error"); return false; });
      }
    })();
  }, []);

  // A push that failed while Toast was closing had no window left to say so
  useEffect(() => {
    if (IS_MOBILE || !dateReady || pushChecked.current) return;
    pushChecked.current = true;
    (async () => {
      try {
        const { close_push_failed: failed } = await loggedInvoke("get_togo_config");
        if (!failed) return;
        const answer = await askUser({ title: "Toast to Go", text: <>Your push didn't finish when Toast closed on <b className="t-count">{fmtDate(failed.slice(0, 10))}</b>, so your other devices can't get those changes yet. Push now?</> });
        if (answer !== "yes") return await loggedInvoke("forget_failed_push");
        if (togoLock.active) return;
        togoLock.active = true;
        setPushing("now");
        try {
          await flushDeckTime();
          await saveOpenEdits();
          await loggedInvoke("push_package", { force: true });
          showToast("Pushed.");
        } catch (e) {
          logError("push after a failed close", e);
          showToast(String(e), "error");
        } finally {
          togoLock.active = false;
          setPushing(null);
        }
      } catch (e) { logError("close push check", e); }
    })();
  }, [dateReady]);

  // Toast to Go pushes on close when the setting asks for it, and a failed push must never
  // trap you in a window that won't shut, so log it and close anyway
  useEffect(() => {
    if (IS_MOBILE) return;
    let unlisten;
    let gone = false;
    (async () => {
      const win = getCurrentWindow();
      const fn = await win.onCloseRequested(async (event) => {
        await flushDeckTime();
        await saveOpenEdits();
        // A push or pull is already in flight, so swallow the repeat close before it can
        // stack dialogs or push twice
        if (togoLock.active) return event.preventDefault();

        let behavior = "ask";
        try {
          ({ close_behavior: behavior } = await loggedInvoke("get_togo_config"));
        } catch (e) {
          logError("get_togo_config on close", e);
          return;
        }
        if (behavior === "never") return;

        event.preventDefault();
        togoLock.active = true;
        try {
          if (behavior === "ask") {
            const answer = await askUser({ title: "Toast to Go", urgent: true, cancel: true, text: "Toast is about to close. Push your changes first?" });
            if (answer === "cancel") return;
            if (answer === "no") return await win.destroy();
          }
          setPushing("close");
          try {
            await loggedInvoke("push_package", { force: true });
          } catch (e) {
            logError("push on close", e);
          }
          await win.destroy(); // not close, which re-fires this handler
        } finally {
          togoLock.active = false;
          setPushing(null);
        }
      });
      // registration is async, cleanup may have already run
      if (gone) fn();
      else unlisten = fn;
    })();
    return () => { gone = true; unlisten?.(); };
  }, []);

  // Roll the day over before anything renders, since child effects run before parent ones
  // and a page mounted alongside this would read the pre-rollover date
  useEffect(() => {
    loggedInvoke("cleanup_orphaned_media").catch(e => logError("cleanup_orphaned_media", e));
    if (dateChecked.current) return;
    dateChecked.current = true;
    (async () => {
      let firstLaunch = false;
      try {
        // Must run before update_date, which inserts the app_date row
        firstLaunch = await loggedInvoke("is_first_launch");
      } catch (e) {
        logError("is_first_launch", e);
      }
      try {
        // A first launch always records today, otherwise the device's refresh setting decides
        if (firstLaunch) await loggedInvoke("update_date");
        else if (getAutoRefresh()) {
          // Every day the refresh hour has fully passed rolls, even when today's hour hasn't come yet
          const until = rolloverUntil();
          if (await confirmBigRollover(until)) await whileWaiting(setWaiting, "date", () => loggedInvoke("update_date", { until }));
        }
      } catch (e) {
        logError("update_date", e);
        showToast(`Couldn't move Toast to today's date. ${IS_MOBILE ? "Tap the refresh arrow" : "Use Refresh Date"} on Home.`, "error");
      } finally {
        setDateReady(true);
        if (firstLaunch) {
          setFirstLaunch(true);
          openHelp();
        }
      }
    })();
  }, []);

  let menuComp;
  switch (menu) {
    case "home":
      menuComp = (
        <Homepage
          setToast={showToast}
          onNavigateToGroup={navigateToGroup}
          onNavigateToPlan={navigateToPlan}
          returnContext={homeReturnContext}
          onConsumeReturnContext={() => setHomeReturnContext(null)}
          refreshDayCount={refreshDayCount}
          onRefreshDay={refreshDay}
          onOpenHelp={openHelp}
          firstLaunch={firstLaunch}
          homeSignal={homeSignal}
          onActivePlanChange={setHomePlanId}
        />
      );
      break;
    case "plans":
      menuComp = (
        <Plans
          setToast={showToast}
          onNavigateToGroup={navigateToGroup}
          returnContext={plansReturnContext}
          onConsumeReturnContext={() => setPlansReturnContext(null)}
          returnTo={returnTo}
          onReturnToOrigin={returnToOrigin}
          homeSignal={homeSignal}
        />
      );
      break;
    case "decks":
      menuComp = (
        <Decks
          setToast={showToast}
          initialDeck={initialDeck}
          onClearInitial={() => setInitialDeck(null)}
          onNavigateToPlan={navigateToPlan}
          returnTo={returnTo}
          onReturnToOrigin={returnToOrigin}
          homeSignal={homeSignal}
        />
      );
      break;
    case "notebooks":
      menuComp = (
        <Notebooks
          setToast={showToast}
          initialNotebook={initialNotebook}
          initialPageId={initialPageId}
          onClearInitial={() => { setInitialNotebook(null); setInitialPageId(null); }}
          returnTo={returnTo}
          onReturnToOrigin={returnToOrigin}
          homeSignal={homeSignal}
        />
      );
      break;
    case "stats":
      menuComp = (
        <Stats
          setToast={showToast}
          onNavigateToGroup={navigateToGroup}
          returnContext={statsReturnContext}
          onConsumeReturnContext={() => setStatsReturnContext(null)}
        />
      );
      break;
    case "togo":
      menuComp = <ToGo setToast={showToast} />;
      break;
    default:
      menuComp = <div style={{ padding: 16 }}>Error</div>;
  }

  const helpTab = helpOpen ? HELP_PAGES[helpPage]?.tab : null;
  const navTab = ({ key, label }) => (
    <button
      key={key}
      className={`app-nav-tab${menu === key ? " active" : ""}${helpTab === key ? " help-spot" : ""}`}
      style={{ "--tab-fill": `var(--nav-btn-${key})` }}
      onClick={() => navigate(key)}
    >
      {IS_MOBILE && <span className="m-tab-ind"><TabIcon name={key} /></span>}
      <span className="app-nav-tab-label">{IS_MOBILE && key === "togo" ? "To Go" : label}</span>
    </button>
  );

  if (IS_MOBILE) {
    return (
      <div className="app-shell">
        <nav className={`app-nav app-nav--${menu} m-topbar`}>
          <div className="app-nav-side app-nav-side--left">
            <div className="app-nav-slot" ref={setNavLeft} />
            <div className="app-nav-logo" title="Toast">
              <img src="/toast-icon.png" alt="Toast" draggable={false} />
            </div>
            <div className="app-nav-title-slot" ref={setNavTitle} />
            {menu !== "home" && <div className="m-root-title">{TABS.find(t => t.key === menu)?.label}</div>}
          </div>
          <div className="app-nav-side app-nav-side--right">
            <div className="app-nav-slot app-nav-actions" ref={setNavRight} />
          </div>
        </nav>
        {dateReady && <HeaderStudyTimer excludePlanId={menu === "home" ? homePlanId : null} />}
        <NavSlotContext.Provider value={{ left: navLeft, title: navTitle, right: navRight }}>
          <div className="app-content">{dateReady ? menuComp : null}</div>
        </NavSlotContext.Provider>
        <nav className={`app-nav app-nav--${menu} m-tabbar${helpOpen ? " app-nav--touring" : ""}`}>{TABS.map(navTab)}</nav>
        {helpOpen && (
          <HowTo page={helpPage} setPage={setHelpPage} onClose={() => setHelpOpen(false)} />
        )}
        {waiting && <WaitOverlay what={waiting} />}
        <AskHost />
      <Toast message={toast.message} type={toast.type} />
      </div>
    );
  }

  return (
    <div className="app-shell">
      <nav className={`app-nav app-nav--${menu}${helpOpen ? " app-nav--touring" : ""}`}>
        <div className="app-nav-side app-nav-side--left">
          <div className="app-nav-slot" ref={setNavLeft} />
          <div className="app-nav-logo" title="Toast">
            <img src="/toast-icon.png" alt="Toast" draggable={false} />
          </div>
          <div className="app-nav-title-slot" ref={setNavTitle} />
        </div>
        <div className="app-nav-center">{TABS.map(navTab)}</div>
        <div className="app-nav-side app-nav-side--right">
          <div className="app-nav-slot app-nav-actions" ref={setNavRight} />
        </div>
      </nav>
      {dateReady && <HeaderStudyTimer excludePlanId={menu === "home" ? homePlanId : null} />}

      <NavSlotContext.Provider value={{ left: navLeft, title: navTitle, right: navRight }}>
        <div className="app-content">{dateReady ? menuComp : null}</div>
      </NavSlotContext.Provider>
      {helpOpen && (
        <HowTo page={helpPage} setPage={setHelpPage} onClose={() => setHelpOpen(false)} />
      )}
      {waiting && <WaitOverlay what={waiting} />}
      {updating && <BusyOverlay title="Updating Toast..." note="Toast will restart by itself when finished." />}
      {pushing && (
        <BusyOverlay
          title="Pushing to Toast to Go..."
          note={`${pushing === "close" ? "Toast will close when this finishes. " : ""}${togoProgressNote(pushProgress)}`}
        />
      )}
      <AskHost />
      <Toast message={toast.message} type={toast.type} />
    </div>
  );
}
