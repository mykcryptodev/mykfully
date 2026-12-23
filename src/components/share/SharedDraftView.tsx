"use client";

import Link from "next/link";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { MAX_COMMENT_LENGTH, MAX_COMMENT_NAME_LENGTH } from "@/lib/share-limits";
import type { SharedDraft } from "@/lib/shares";
import { PreviewPost } from "../composer/Preview";
import { api, ApiError } from "../lib/api";
import { IconCheckCircle } from "../ui/icons";

const NAME_KEY = "myk:comment-name";
const FIELD = "block w-full rounded-lg border border-line-strong bg-canvas px-3 py-2 text-sm text-ink placeholder:text-muted focus-visible:outline-2 focus-visible:outline-accent";

function CommentForm({ token, postId, label, username }: { token: string; postId: string; label: string; username: string }) {
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const formId = useId();
  const nameRef = useRef<HTMLInputElement>(null);
  const bodyRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (!open) return;
    let saved = "";
    try {
      saved = localStorage.getItem(NAME_KEY) ?? "";
    } catch {}
    setName((current) => current || saved);
    (saved ? bodyRef : nameRef).current?.focus();
  }, [open]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await api.addShareComment(token, { postId, name, body });
      try {
        localStorage.setItem(NAME_KEY, name.trim());
      } catch {}
      setBody("");
      setSent(true);
      setOpen(false);
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Couldn’t send your comment. Try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mt-3 font-sans">
      {sent && !open && (
        <p role="status" className="mb-2 flex items-center gap-1.5 text-sm text-muted">
          <IconCheckCircle size={15} className="text-success" /> Comment sent to @{username}
        </p>
      )}
      {!open ? (
        <button
          type="button"
          aria-label={`Comment on ${label}`}
          onClick={() => setOpen(true)}
          className="rounded-full border border-line-strong px-3.5 py-1 text-[13px] font-bold text-ink hover:bg-hover"
        >
          {sent ? "Comment again" : "Comment"}
        </button>
      ) : (
        <form aria-label={`Comment on ${label}`} onSubmit={submit} className="space-y-2 rounded-xl border border-line-strong p-3">
          <label htmlFor={`${formId}-name`} className="sr-only">Your name</label>
          <input
            ref={nameRef}
            id={`${formId}-name`}
            required
            autoComplete="name"
            maxLength={MAX_COMMENT_NAME_LENGTH}
            placeholder="Your name"
            value={name}
            onChange={(event) => setName(event.target.value)}
            className={FIELD}
          />
          <label htmlFor={`${formId}-body`} className="sr-only">Comment</label>
          <textarea
            ref={bodyRef}
            id={`${formId}-body`}
            required
            rows={3}
            maxLength={MAX_COMMENT_LENGTH}
            placeholder="What would you change?"
            value={body}
            onChange={(event) => setBody(event.target.value)}
            className={`${FIELD} resize-y`}
          />
          {error && <p role="alert" className="text-sm text-danger">{error}</p>}
          <div className="flex items-center justify-end gap-2">
            <span className="mr-auto text-xs text-muted">Only @{username} will see this.</span>
            <button type="button" disabled={busy} onClick={() => setOpen(false)}
              className="h-8 rounded-full px-3 text-[13px] font-bold text-ink hover:bg-hover disabled:opacity-50">
              Cancel
            </button>
            <button type="submit" disabled={busy || !name.trim() || !body.trim()}
              className="h-8 rounded-full bg-accent px-4 text-[13px] font-bold text-white hover:bg-accent-hover disabled:opacity-50">
              {busy ? "Sending…" : "Send"}
            </button>
          </div>
        </form>
      )}
    </div>
  );
}

/** The public page behind a share link: the thread as X shows it, with a private comment box per post. */
export function SharedDraftView({ token, draft: { author, posts } }: { token: string; draft: SharedDraft }) {
  const mediaSrc = (id: string) => `/api/share/${token}/media/${encodeURIComponent(id)}`;
  return (
    <main className="mx-auto min-h-screen w-full max-w-[600px] bg-canvas pb-12 text-ink sm:border-x sm:border-line">
      <header className="border-b border-line px-4 py-4">
        <h1 className="text-lg font-bold">Draft by {author.name}</h1>
        <p className="mt-0.5 text-sm text-muted">Tell @{author.username} what you think. Comments are private to them.</p>
      </header>
      <div className="font-tweet">
        {posts.map((post, index) => (
          <PreviewPost
            key={post.id}
            post={post}
            me={author}
            last={index === posts.length - 1}
            number={posts.length > 1 ? `${index + 1}/${posts.length}` : undefined}
            mediaSrc={mediaSrc}
            footer={
              <CommentForm
                token={token}
                postId={post.id}
                label={posts.length > 1 ? `post ${index + 1}` : "this post"}
                username={author.username}
              />
            }
          />
        ))}
      </div>
      <footer className="mt-6 border-t border-line px-4 pt-4 text-center text-xs text-muted">
        Shared with <Link href="/" className="text-accent hover:underline">mykfully</Link>
      </footer>
    </main>
  );
}
