import { useCallback, useEffect, useState } from "react";
import { api, type DraftFeedback } from "../lib/api";

/** A draft's share link and comments. Refetched when the tab becomes visible, so new comments show up. */
export function useDraftFeedback(draftId: string | null) {
  const [loaded, setLoaded] = useState<{ draftId: string; feedback: DraftFeedback } | null>(null);

  const refresh = useCallback(async () => {
    if (!draftId) return;
    const feedback = await api.getFeedback(draftId);
    setLoaded({ draftId, feedback });
  }, [draftId]);

  useEffect(() => {
    const load = () => {
      if (document.visibilityState === "visible") void refresh().catch(() => {});
    };
    load();
    document.addEventListener("visibilitychange", load);
    return () => document.removeEventListener("visibilitychange", load);
  }, [refresh]);

  return { feedback: loaded?.draftId === draftId ? loaded.feedback : null, refresh };
}
