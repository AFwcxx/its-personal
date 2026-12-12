import { onBeforeUnmount, onMounted, watch } from "vue";

export function useChangePolling({ isUnlocked, check, initialRefresh, reconnect }: {
  isUnlocked: () => boolean;
  check: (canPoll: () => boolean) => Promise<void>;
  initialRefresh?: () => Promise<void>;
  reconnect?: () => Promise<void>;
}) {
  let mounted = false;
  let timer: number | undefined;
  let busy = false;
  let reconnecting = false;
  let resumePending = false;
  const eligible = () => mounted && isUnlocked() && document.visibilityState === "visible" && navigator.onLine !== false;
  const canPoll = () => eligible() && !reconnecting;

  function run(work: () => Promise<void>) {
    busy = true;
    void Promise.resolve().then(work).catch(() => undefined).finally(() => {
      busy = false;
      if (resumePending) tick();
    });
  }

  function tick() {
    if (busy || !canPoll()) return;
    resumePending = false;
    run(async () => {
      if (canPoll()) await check(canPoll);
    });
  }

  function stopTimer() {
    window.clearInterval(timer);
    timer = undefined;
    resumePending = false;
  }

  function update(resume = true) {
    if (!eligible()) stopTimer();
    else if (timer === undefined) {
      timer = window.setInterval(tick, 5_000);
      if (resume && !reconnecting) {
        resumePending = true;
        tick();
      }
    }
  }

  const onStateChange = () => update();
  function onOnline() {
    if (!reconnect || !isUnlocked() || navigator.onLine === false) {
      update();
      return;
    }
    if (!reconnecting) {
      // The full reconnect refresh also catches up on remote Planner changes.
      reconnecting = true;
      stopTimer();
      void reconnect().catch(() => undefined).finally(() => { reconnecting = false; });
    }
    update(false);
  }

  onMounted(() => {
    mounted = true;
    document.addEventListener("visibilitychange", onStateChange);
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onStateChange);
    if (initialRefresh) run(initialRefresh);
    update(false);
  });
  watch(isUnlocked, onStateChange);
  onBeforeUnmount(() => {
    mounted = false;
    stopTimer();
    document.removeEventListener("visibilitychange", onStateChange);
    window.removeEventListener("online", onOnline);
    window.removeEventListener("offline", onStateChange);
  });
}
