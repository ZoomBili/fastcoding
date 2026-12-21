<script lang="ts">
  import { onMount } from "svelte";
  import { connection } from "$lib/utils/connection.svelte";
  import { getTransport } from "$lib/transport";
  import { t } from "$lib/i18n/index.svelte";

  let retrying = $state(false);
  let retryTimer: ReturnType<typeof setTimeout> | null = null;

  function retry() {
    if (retrying) return;
    retrying = true;
    getTransport().forceReconnect?.();
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = setTimeout(() => {
      retrying = false;
      retryTimer = null;
    }, 1500);
  }

  onMount(() => {
    const onOnline = () => {
      if (connection.status === "reconnecting") retry();
    };
    window.addEventListener("online", onOnline);
    return () => {
      window.removeEventListener("online", onOnline);
      if (retryTimer) clearTimeout(retryTimer);
    };
  });
</script>

{#if connection.status === "reconnecting"}
  <div
    class="pointer-events-none fixed inset-x-0 top-0 z-[60] flex justify-center px-3 pt-[max(0.5rem,env(safe-area-inset-top))]"
  >
    <div
      role="status"
      aria-live="polite"
      class="pointer-events-auto flex items-center gap-2 rounded-full border border-amber-500/40 bg-background/95 px-3 py-1.5 text-xs shadow-lg backdrop-blur"
    >
      <span class="h-2 w-2 shrink-0 animate-pulse rounded-full bg-amber-500"></span>
      <span class="max-w-[60vw] truncate">{t("connection_reconnecting")}</span>
      <button
        type="button"
        class="shrink-0 font-medium text-primary hover:underline disabled:opacity-50"
        disabled={retrying}
        onclick={retry}
      >
        {t("connection_retry")}
      </button>
    </div>
  </div>
{/if}
