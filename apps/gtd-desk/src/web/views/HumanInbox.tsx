import { CaptureAttachments } from "../components/capture-images";
import { Component, useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import type { CardOption } from "@ng/protocol";
import { EFFORT_LABELS, type ArtifactDTO, type Effort, type HumanItemDTO as Item, type StatusDTO } from "../../shared/api";
import { References } from "../components/bits";
import { Chevron } from "../components/controls";
import { PlanEditor, hasUnsavedPlan, retainUnsavedPlans } from "../components/PlanEditor";
import { Parked } from "../components/Parked";
import { dueText } from "../text";
import { api } from "../api";
import { DraftEditor, DraftRefreshNotice, retainUnsaved, useDraft } from "../components/draft";
import { Markdown, renderInline } from "../components/markdown";
import { Empty, ErrorState, Loading } from "../components/states";
import { serverTimeForLocalDate, toFailure, useNavigate, useNow, useResource, useStatus, useToast, useViewKeys } from "../state";

const pool = api.humanItems;

type ScrollSnapshot = { stage: HTMLElement; list: HTMLElement; scroller: HTMLElement; top: number; listTop: number; selected: { row: HTMLElement; top: number } | null };

// React restores focus after moving keyed rows. Capture before that DOM update so a background reorder
// keeps the visible selected row in place, or preserves the reader's position when it is off screen.
class InboxScroll extends Component<{ data: unknown; listRef: RefObject<HTMLElement | null>; children: ReactNode }, {}, ScrollSnapshot | null> {
  override getSnapshotBeforeUpdate(previous: Readonly<typeof this.props>): ScrollSnapshot | null {
    if (previous.data === this.props.data) return null;
    const list = this.props.listRef.current;
    const stage = list?.closest<HTMLElement>(".stage");
    if (!list || !stage) return null;
    const scroller = /^(auto|scroll)$/.test(getComputedStyle(list).overflowY) ? list : stage;
    const row = list.querySelector<HTMLElement>('.inbox-row[aria-current="true"]');
    const box = row?.getBoundingClientRect();
    const pane = scroller.getBoundingClientRect();
    const outer = stage.getBoundingClientRect();
    const visible = box && box.top >= Math.max(pane.top, outer.top) && box.bottom <= Math.min(pane.bottom, outer.bottom);
    return { stage, list, scroller, top: stage.scrollTop, listTop: list.scrollTop, selected: row && visible ? { row, top: box.top } : null };
  }
  override componentDidUpdate(_previous: Readonly<typeof this.props>, _state: {}, snapshot: ScrollSnapshot | null) {
    if (!snapshot) return;
    snapshot.stage.scrollTop = snapshot.top;
    snapshot.list.scrollTop = snapshot.listTop;
    const row = this.props.listRef.current?.querySelector<HTMLElement>('.inbox-row[aria-current="true"]');
    if (snapshot.selected && snapshot.selected.row === row) snapshot.scroller.scrollTop += row.getBoundingClientRect().top - snapshot.selected.top;
  }
  override render() { return this.props.children; }
}

export function HumanInbox({ cardId }: { cardId?: string | undefined }) {
  const res = useResource("human-inbox", pool, ["inbox", "radar", "status"]);
  const navigate = useNavigate();
  const [filter, setFilter] = useState("all");
  const [revisingOpen, setRevisingOpen] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(cardId ?? null);
  const editingItem = useRef<Item | null>(null);
  const listRef = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    if (cardId) setSelectedId(cardId);
  }, [cardId]);
  const items = (res.data?.items ?? [])
    .filter(i => filter === "all" || i.category === filter || i.id === cardId)
    .sort((a, b) => b.category.localeCompare(a.category) || (a.dueAt ?? Infinity) - (b.dueAt ?? Infinity));
  const revising = (res.data?.revising ?? [])
    .filter(i => filter === "all" || i.category === filter || i.id === cardId);
  const editingFallback = editing && editingItem.current?.proposal && editingItem.current.id === editing ? editingItem.current : undefined;
  const item = items.find(i => i.id === selectedId) ?? revising.find(i => i.id === selectedId) ?? editingFallback ?? items[0];
  useLayoutEffect(() => {
    if (item && revising.some(r => r.id === item.id)) setRevisingOpen(true);
  }, [item?.id, revising.length]);
  useLayoutEffect(() => { if (item) setSelectedId(item.id); }, [item?.id]);
  useLayoutEffect(() => {
    listRef.current?.querySelector<HTMLElement>('.inbox-row[aria-current="true"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [item?.id]);
  useEffect(() => {
    if (res.data) {
      retainUnsaved(res.data.openArtifactIds);
      retainUnsavedPlans(res.data.openArtifactIds, editing);
    }
  }, [res.data, editing]);
  const focused = !!item && editing === item.id;
  const choose = (id: string) => {
    setEditing(null);
    setSelectedId(id);
    navigate({ view: "inbox", cardId: id });
  };
  useViewKeys((e) => {
    if (e.key === "Escape" && focused && !item?.proposal && !e.isComposing) {
      setEditing(null);
      return true;
    }
    if (!focused && e.key.toLowerCase() === "n" && items.length) {
      choose(items[(items.findIndex((i) => i.id === item?.id) + 1) % items.length]!.id);
      return true;
    }
    return false;
  });
  if (!res.data)
    return res.error ? <ErrorState title="待办未能载入" error={res.error} onRetry={res.reload} /> : <Loading label="正在载入待办" />;
  const { questions } = res.data;
  return (
    <InboxScroll data={res.data} listRef={listRef}>
    <div className={focused ? "human-inbox editing" : "human-inbox"}>
      {!focused && (
        <aside className="human-list" ref={listRef}>
          <div className="section-head">
            <h2>待我处理</h2>
            <select aria-label="筛选事项" value={filter} onChange={e => {
              setFilter(e.target.value);
              if (cardId) navigate({ view: "inbox" });
            }}>
              <option value="all">全部</option>
              <option value="decision">需拍板</option>
              <option value="action">待我动手</option>
            </select>
          </div>
          {filter === "all" && questions.length > 0 && (
            <section>
              <h3>后台在问你</h3>
              {questions.map((q) => (
                <button type="button" className="inbox-row" key={q.cellId} onClick={() => navigate({ view: "agents", cellId: q.cellId })}>
                  <strong>{q.text.length > 80 ? `${q.text.slice(0, 80)}…` : q.text}</strong>
                  <small>{q.from}{q.stopped ? " · 已停靠或暂停，暂时不用答" : " · 去对话里回答 →"}</small>
                </button>
              ))}
            </section>
          )}
          {[true, false].map((waiting) => {
            const group = items.filter((i) => (i.category === "decision") === waiting);
            return (
              group.length > 0 && (
                <section key={String(waiting)}>
                  <h3>{waiting ? "后台正等着" : "待我动手"}</h3>
                  {group.map((i) => (
                    <button type="button" className="inbox-row" key={i.id} aria-current={i.id === item?.id} onClick={() => choose(i.id)}>
                      <strong>{i.title}</strong>
                      <CaptureAttachments items={i.attachments} compact />
                      {i.project && (
                        <small>
                          {i.project.title}
                          {i.project.parked ? " · 已停靠" : i.project.paused && " · 已暂停"}
                        </small>
                      )}
                    </button>
                  ))}
                </section>
              )
            );
          })}
          {revising.length > 0 && (
            <div className="someday">
              <button type="button" className="disclosure" aria-expanded={revisingOpen} onClick={() => setRevisingOpen((o) => !o)}>
                <Chevron dir="right" open={revisingOpen} />
                后台修订中 <span className="count">{revising.length}</span>
              </button>
              {revisingOpen && (
                <div>
                  {revising.map((i) => (
                    <button type="button" className="inbox-row" key={i.id} aria-current={i.id === item?.id} onClick={() => choose(i.id)}>
                      <strong>{i.title}</strong>
                      <small>
                        修订中
                        {i.project ? ` · ${i.project.title}` : ""}
                        {i.revisionNote ? ` · ${i.revisionNote.length > 40 ? `${i.revisionNote.slice(0, 40)}…` : i.revisionNote}` : ""}
                      </small>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
        </aside>
      )}
      {item ? (
        <Detail
          key={item.id}
          item={item}
          focused={focused}
          toggle={() => {
            editingItem.current = focused ? null : item;
            setEditing(focused ? null : item.id);
          }}
          refresh={res.reload}
          reloadItem={async () => {
            const latest = await pool();
            res.set(latest);
            return latest.items.find(i => i.id === item.id) ?? latest.revising?.find(i => i.id === item.id);
          }}
        />
      ) : (
        <Empty title={questions.length > 0 ? "没有待处理的卡片" : "待办已清空"}>
          {questions.length > 0
            ? "后台有问题在等你回答，见左侧。"
            : revising.length > 0
              ? `有 ${revising.length} 张卡正在后台按你的意见修改，新版就绪后会自动回到这里。`
              : "有新的事项时会出现在这里。"}
        </Empty>
      )}
    </div>
    </InboxScroll>
  );
}

function Detail({
  item,
  focused,
  toggle,
  refresh,
  reloadItem,
}: {
  item: Item;
  focused: boolean;
  toggle(): void;
  refresh(): void;
  reloadItem(): Promise<Item | undefined>;
}) {
  const draft = useDraft(item.artifact);
  const now = useNow();
  const toast = useToast();
  const navigate = useNavigate();
  const { setStatus } = useStatus();
  const isRevising = item.status === "revising";
  const [editingChoice, setEditingChoice] = useState<{ itemId: string; optionId: string } | null>(null);
  const [reviewedRevision, setReviewedRevision] = useState(item.itemRevision);
  const itemChanged = reviewedRevision < item.itemRevision;
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const submitting = useRef(false);
  const [message, setMessage] = useState("");
  const plan = item.proposal;
  const [confirm, setConfirm] = useState<{ id: string; scope: string; text: string } | null>(null);
  useEffect(() => {
    if (!focused || plan) return;
    const save = (e: KeyboardEvent) => {
      if (e.defaultPrevented || document.querySelector('dialog[open], [role="dialog"]')) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        void draft?.save();
      }
    };
    window.addEventListener("keydown", save);
    return () => window.removeEventListener("keydown", save);
  }, [focused, draft, plan]);
  const [postponeTo, setPostponeTo] = useState("");
  function cancelChoice() {
    setEditingChoice(null);
    setConfirm(null);
    setNotes({});
    setPostponeTo("");
    setMessage("");
  }
  async function decide(o: CardOption) {
    if (submitting.current) return;
    if (itemChanged) {
      setMessage("请先核对最新事项");
      return;
    }
    if (o.effect === "defer" && postponeTo && !(serverTimeForLocalDate(postponeTo) > now)) {
      setMessage("请选择将来的提醒时间");
      return;
    }
    const note = notes[o.id] ?? "";
    if ((o.effect === "defer" || (o.input && o.input.mode !== "none")) && (editingChoice?.itemId !== item.id || editingChoice.optionId !== o.id)) {
      setEditingChoice({ itemId: item.id, optionId: o.id });
      setConfirm(null);
      setMessage("");
      return;
    }
    if (o.input?.mode === "required" && !note.trim()) {
      setMessage("请填写说明");
      return;
    }
    if (hasUnsavedPlan(item.id) || draft?.dirty || draft?.conflict || draft?.saving) {
      setMessage("请先保存并核对当前版本");
      return;
    }
    if (draft?.refreshedTo != null || (draft && item.artifact && draft.base.version < item.artifact.version)) {
      setMessage("请先核对新版草稿");
      return;
    }
    const resume = item.resumeTarget && o.effect !== "defer" && o.effect !== "terminate";
    const closure = o.terminateMode === "cancel_task" ? item.closeTargets[o.id] ?? [] : [];
    const scope = JSON.stringify([item.itemRevision, resume ? item.resumeTarget?.id : null, o.targetCellIds, closure.map(t => t.id)]);
    const prompt = [
      o.confirm,
      o.terminateMode === "cancel_task" && "将关闭以下任务：" + closure.map(t => t.title).join("、"),
      resume && `恢复「${item.resumeTarget?.title}」并处理这件事？`,
    ]
      .filter(Boolean)
      .join("\n");
    if (prompt && (confirm?.id !== o.id || confirm.scope !== scope || confirm.text !== prompt)) {
      setConfirm({ id: o.id, scope, text: prompt });
      return;
    }
    setConfirm(null);
    submitting.current = true;
    setBusy(true);
    try {
      const result = await api.decide(item.id, {
        optionId: o.id,
        seenItemRevision: item.itemRevision,
        ...(draft ? { seenArtifactVersion: draft.base.version } : {}),
        note,
        ...(o.effect === "defer" && postponeTo ? { until: serverTimeForLocalDate(postponeTo) } : {}),
        ...(resume && item.resumeTarget ? { resumeProjectId: item.resumeTarget.id } : {}),
        ...(o.terminateMode === "cancel_task"
          ? { confirmedTargets: o.targetCellIds, confirmedClosure: closure.map(t => t.id) }
          : {}),
      });
      setStatus(result.deskStatus);
      if (result.status === "revising") setReviewedRevision(item.itemRevision + 1);
      const id = result.activityId;
      toast({
        tone: "success",
        text: result.status === "revising" ? "修改意见已送达，卡片已转入修订中" : "已处理",
        ...(id
          ? {
              action: {
                label: "撤销",
                run: () => {
                  void api.undo(id)
                    .then((r) => {
                      setStatus(r.deskStatus);
                      toast({ tone: "info", text: r.message });
                      refresh();
                    })
                    .catch((err) => toast({ tone: "error", text: toFailure(err).message }));
                },
              },
            }
          : {}),
      });
      cancelChoice();
    } catch (err) {
      const failure = toFailure(err);
      const text = failure.code === "bounds_violation"
        ? "没有权限执行这项操作"
        : failure.status === 404 ? "事项已移除"
        : /[㐀-鿿]/.test(failure.message) ? failure.message
        : failure.status === 409 ? "事项内容已变动，请核对后重新提交"
        : failure.status === 400 ? "请检查填写的说明和选项" : "提交失败，请稍后重试";
      setMessage(text);
      toast({ tone: "warn", text });
    } finally {
      submitting.current = false;
      setBusy(false);
      refresh();
    }
  }
  const renderChoice = (o: CardOption) => (
    <div className="inbox-choice" key={o.id}>
      <button
        type="button"
        disabled={busy}
        className={o.primary || item.options[0] === o ? "btn primary" : "btn"}
        onClick={() => void decide(o)}
      >
        {o.label}
      </button>
      {o.hint && <small>{o.hint}</small>}
      {!itemChanged && confirm?.id === o.id && (
        <div role="alert">
          <p>{confirm.text}</p>
          <button type="button" className="btn" onClick={() => setConfirm(null)}>
            返回
          </button>
          <button type="button" className="btn primary" onClick={() => void decide(o)}>
            确认{o.label}
          </button>
        </div>
      )}
      {editingChoice?.itemId === item.id && editingChoice.optionId === o.id && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void decide(o);
          }}
        >
          {o.effect === "defer" && (
            <label>
              再次提醒时间
              <input type="datetime-local" value={postponeTo} onChange={(e) => setPostponeTo(e.target.value)} />
            </label>
          )}
          {o.input && o.input.mode !== "none" && (
            <input
              autoFocus
              aria-label={o.input?.placeholder ?? "备注"}
              placeholder={o.input?.placeholder ?? (o.input?.mode === "optional" ? "备注可留空，回车提交" : "填写说明后回车")}
              value={notes[o.id] ?? ""}
              onChange={(e) => setNotes({ ...notes, [o.id]: e.target.value })}
            />
          )}
          <button type="submit" className="btn sm" disabled={busy || itemChanged}>
            {o.effect !== "defer" ? "提交" : postponeTo ? "按选定时间提醒" : "明天提醒"}
          </button>
          <button type="button" className="btn sm ghost" disabled={busy} onClick={cancelChoice}>取消</button>
        </form>
      )}
    </div>
  );
  const description = item.description !== item.title ? item.description : undefined;
  const summary = item.prep?.summary;
  const showSummary = summary && summary !== item.title && summary !== description;
  const reference = (
    <div className="inbox-reference">
      {item.source && (
        <p>
          来源 ·{" "}
          {item.source.uri && /^https?:\/\//i.test(item.source.uri) ? <a href={item.source.uri} target="_blank" rel="noreferrer noopener">{item.source.label}</a> : item.source.label}
        </p>
      )}
      {item.rawInput?.text && <blockquote>{item.rawInput.text}</blockquote>}
      <CaptureAttachments items={item.attachments} />
      {showSummary && <p>{renderInline(summary)}</p>}
      {item.prep && <References items={item.prep.checked} />}
      {item.dueAt && <p>到期 · {dueText(item.dueAt, now)}</p>}
      {item.effort && <p>预计投入 · {EFFORT_LABELS[item.effort as Effort] ?? item.effort}</p>}
    </div>
  );
  return (
    <article className={focused ? "inbox-detail split split-8-4" : "inbox-detail"}>
      <section className="inbox-paper">
        <h1>{item.title}</h1>
        {isRevising && (
          <div className="banner info" role="status">
            <div>
              <strong>后台正在按你的意见修改中，新版就绪后会自动回到「待我处理」。</strong>
              {item.revisionNote && <p className="small muted">修改意见：{item.revisionNote}</p>}
            </div>
            {item.cellId && (
              <button
                type="button"
                className="btn sm"
                onClick={() => navigate({ view: "agents", ...(item.project ? { projectId: item.project.id } : {}), cellId: item.cellId! })}
              >
                查看后台进展 →
              </button>
            )}
          </div>
        )}
        {!isRevising && itemChanged && <div className="banner warn" role="alert">
          <strong>事项已更新，请核对最新内容和选项。</strong>
          <button type="button" className="btn sm" onClick={() => {
            setReviewedRevision(item.itemRevision);
            setConfirm(null);
            setMessage("");
          }}>已核对最新事项</button>
          {(editingChoice || confirm) && <button type="button" className="btn sm ghost" onClick={cancelChoice}>取消</button>}
        </div>}
        {!focused && reference}
        {item.project && (
          <p>
            {item.project.title}
            {item.project.parked ? " · 所属项目已停靠" : item.project.paused && " · 所属项目已暂停"}
          </p>
        )}
        {item.projects
          .filter((p) => p.id !== item.project?.id)
          .map((p) => (
            <p key={p.id}>
              <a href={`#/agents/${encodeURIComponent(p.id)}`}>{p.title}</a>
            </p>
          ))}
        {description && <p className="preserve-lines">{renderInline(description)}</p>}
        {plan && (
          <section className="inbox-plan-summary">
            <p>{plan.outcome}</p>
            {plan.background && <p>{plan.background}</p>}
            {plan.runnerOverride && <p>项目 Runner <code>{[plan.runnerOverride.engine, plan.runnerOverride.model, plan.runnerOverride.effort].filter(Boolean).join(" · ")}</code></p>}
            {plan.cwd && (
              <p>
                工作目录 <code>{plan.cwd}</code>
              </p>
            )}
            {plan.repos?.map((r) => (
              <div key={r.cwd}>
                {r.name} · <code>{r.cwd}</code>
              </div>
            ))}
            {plan.phases?.join(" → ")}
            <ol>
              {plan.actions?.map((a, i) => (
                <li key={i}>{a.title} · {{ human: "主人", agent: "分身", waiting: "等回复" }[a.owner]}{a.effort && ` · ${EFFORT_LABELS[a.effort]}`}{a.nextStep && ` · ${a.nextStep}`}</li>
              ))}
            </ol>
          </section>
        )}
        {item.artifact && (
          <>
            {!isRevising && (
              <button className="btn" type="button" onClick={toggle}>
                {focused ? "回到事项" : "展开专注编辑"}
              </button>
            )}            {!focused && hasUnsavedPlan(item.id) && <p role="status">方案有未保存的修改，请展开编辑后保存或放弃。</p>}
            {!focused && draft && <DraftRefreshNotice draft={draft} />}
            {plan ? (
              focused && (
                <PlanEditor
                  item={item}
                  onClose={toggle}
                  onSaved={(result) => {
                    if (result.ok) draft?.saved(result.artifact);
                    cancelChoice();
                    toggle();
                    refresh();
                  }}
                  reloadItem={reloadItem}
                />
              )
            ) : focused && draft ? (
              <DraftEditor draft={draft} roomy minRows={16} />
            ) : (
              <ArtifactPreview format={item.artifact.format} text={draft?.text ?? item.artifact.body} />
            )}
          </>
        )}
      </section>
      <aside className="inbox-actions">
        {focused && (
          <>
            <h2>参考资料</h2>
            {reference}
          </>
        )}
        {draft && <Parked draft={draft} structured={!!plan} />}
        {!(focused && plan) && item.options.filter((o) => o.group !== "more").map(renderChoice)}
        {!(focused && plan) && item.options.some((o) => o.group === "more") && (
          <details>
            <summary>更多</summary>
            {!(focused && plan) && item.options.filter((o) => o.group === "more").map(renderChoice)}
          </details>
        )}
        {message && (
          <p role="alert">
            {message}{" "}
            <button
              className="btn sm"
              onClick={refresh}
            >
              查看最新选项
            </button>
          </p>
        )}
      </aside>
    </article>
  );
}

function ArtifactPreview({ format, text }: { format: ArtifactDTO["format"]; text: string }) {
  if (format === "markdown") return <Markdown className="draft-preview" text={text} />;
  if (format === "json") {
    let body = text;
    try {
      body = JSON.stringify(JSON.parse(text), null, 2);
    } catch {
      // An unfinished local edit can still be previewed as source.
    }
    return <pre className="draft-preview mono">{body}</pre>;
  }
  return <pre className="draft-preview">{text}</pre>;
}
