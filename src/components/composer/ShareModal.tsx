"use client";

import { useState } from "react";
import { api, type DraftFeedback, type ThreadPost } from "../lib/api";
import { relativeShort } from "../lib/time";
import { Modal } from "../ui/Modal";
import { Spinner } from "../ui/Spinner";
import { IconTrash, IconX } from "../ui/icons";

/** Turn a draft's public link on or off, and read the comments people left through it. */
export function ShareModal({
  draftId, feedback, posts, tz, onChange, onClose, toast,
}: {
  draftId: string;
  feedback: DraftFeedback | null;
  posts: ThreadPost[];
  tz: string;
  onChange: () => Promise<void>;
  onClose: () => void;
  toast: (message: string, tone?: "error") => void;
}) {
  const [busy, setBusy] = useState(false);

  const run = async (action: () => Promise<unknown>, fallback: string) => {
    setBusy(true);
    try {
      await action();
      await onChange();
    } catch (e) {
      toast(e instanceof Error ? e.message : fallback, "error");
    } finally {
      setBusy(false);
    }
  };

  const copy = async (url: string, copied: string, failed: string) => {
    // Some browsers refuse clipboard writes; the link stays visible for copying by hand.
    const ok = await navigator.clipboard.writeText(url).then(() => true, () => false);
    toast(ok ? copied : failed);
  };

  const create = () => run(async () => {
    const { url } = await api.createShare(draftId);
    await copy(url, "Link created and copied", "Link created");
  }, "Couldn’t create the link");

  const postLabel = (postId: string) => {
    const index = posts.findIndex((post) => post.id === postId);
    if (index < 0) return "On a removed post";
    const text = posts[index].text.trim();
    return `Post ${index + 1}${text ? ` · ${text}` : ""}`;
  };

  return (
    <Modal open onClose={onClose} labelledBy="share-title" className="flex max-h-[85vh] max-w-[460px] flex-col overflow-hidden">
      <header className="flex items-center justify-between px-5 pt-4">
        <h2 id="share-title" className="text-lg font-bold text-ink">Share for feedback</h2>
        <button type="button" aria-label="Close" onClick={onClose} className="rounded-lg p-1.5 text-muted hover:bg-hover hover:text-ink">
          <IconX size={17} />
        </button>
      </header>
      {!feedback ? (
        <div className="flex justify-center py-12 text-accent"><Spinner size={22} /></div>
      ) : (
        <div className="min-h-0 overflow-y-auto px-5 pb-5 pt-1">
          <p className="text-sm text-muted">
            Anyone with the link can read this draft, including later edits, and send you comments. They don’t need an account.
          </p>
          {feedback.url ? (
            <>
              <div className="mt-4 flex gap-2">
                <input
                  readOnly
                  aria-label="Share link"
                  value={feedback.url}
                  onFocus={(event) => event.target.select()}
                  className="min-w-0 flex-1 rounded-lg border border-line-strong bg-canvas px-3 text-sm text-ink"
                />
                <button
                  type="button"
                  data-autofocus
                  onClick={() => copy(feedback.url!, "Link copied", "Couldn’t copy. Select the link and copy it.")}
                  className="h-9 rounded-full bg-accent px-4 text-sm font-bold text-white hover:bg-accent-hover"
                >
                  Copy
                </button>
              </div>
              <div className="mt-2 flex justify-between text-[13px] font-semibold">
                <a href={feedback.url} target="_blank" rel="noreferrer" className="text-accent hover:underline">Open link</a>
                <button type="button" disabled={busy} className="text-danger hover:underline disabled:opacity-50"
                  title="The link stops working right away. Sharing again makes a new link."
                  onClick={() => run(async () => {
                    await api.revokeShare(draftId);
                    toast("Link turned off");
                  }, "Couldn’t turn off the link")}>
                  Turn off link
                </button>
              </div>
            </>
          ) : (
            <button type="button" data-autofocus disabled={busy} onClick={create}
              className="mt-4 h-10 w-full rounded-full bg-accent text-sm font-bold text-white hover:bg-accent-hover disabled:opacity-50">
              {busy ? "Working…" : "Create and copy link"}
            </button>
          )}

          <h3 className="mt-6 text-sm font-bold text-ink">Comments{feedback.comments.length > 0 && ` (${feedback.comments.length})`}</h3>
          {feedback.comments.length === 0 ? (
            <p className="mt-1 text-sm text-muted">No comments yet.</p>
          ) : (
            <ul className="mt-1 divide-y divide-line">
              {feedback.comments.map((comment) => (
                <li key={comment.id} className="flex gap-2 py-3">
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-xs text-muted">{postLabel(comment.postId)}</p>
                    <p className="mt-0.5 flex gap-1.5 text-sm">
                      <span className="truncate font-bold text-ink">{comment.authorName}</span>
                      <span className="shrink-0 text-muted">{relativeShort(comment.createdAt, tz)}</span>
                    </p>
                    <p className="whitespace-pre-wrap break-words text-sm text-ink">{comment.body}</p>
                  </div>
                  <button type="button" disabled={busy} aria-label={`Delete comment from ${comment.authorName}`} title="Delete comment"
                    className="self-start rounded-lg p-1.5 text-muted hover:bg-danger/10 hover:text-danger disabled:opacity-50"
                    onClick={() => run(() => api.deleteComment(draftId, comment.id), "Couldn’t delete the comment")}>
                    <IconTrash size={15} />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </Modal>
  );
}
