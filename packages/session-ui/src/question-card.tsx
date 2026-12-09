import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Collapsible } from "@base-ui/react/collapsible";
import type { ConversationQuestionnaire } from "@agentkib/web-client";
import { useDelayedBusy } from "./delayed-busy";
import type { InteractionNotice, QuestionDockItem } from "./interaction-card";
import {
  Frame,
  Icon,
  InlineFailure,
  InlineOutcome,
  NoticeLine,
  resolveInteractionStaleLabel,
  StalePill,
  TerminalHandoverBar,
  ghostIcon,
  spinner,
  type FrameProps,
  type FrameTone,
} from "./interaction-frame";
import {
  answerProblem,
  interactionCardCopy,
  MAX_ANSWER_BYTES,
  MAX_ANSWER_LENGTH,
  observedQuestionRequest,
  ownValue,
  sanitizedAnswerNotes,
  splitRecommendedOptionLabel,
  supportedQuestionRequest,
  type InteractionCardCopy,
  type InteractionLocale,
  type InteractionQuestionRequest,
} from "./interaction-model";
import type { SessionSurface } from "./session-surface-copy";
import {
  inactiveQuestionNumber,
  questionGroup,
  questionNumber,
  questionOptionBase,
} from "./question-option-styles";

type Question = InteractionQuestionRequest["questions"][number];

function QuestionPrompt({
  question,
  id,
  history = false,
}: {
  question: Pick<Question, "header" | "question">;
  id?: string;
  history?: boolean;
}) {
  return (
    <div className="min-w-0 shrink-0">
      {question.header && (
        <p className="mb-1 break-words text-[11.5px] font-medium text-muted-foreground">
          {question.header}
        </p>
      )}
      <h3
        id={id}
        className={`break-words font-medium leading-[1.48] tracking-[-0.01em] text-foreground ${
          history ? "text-sm" : "text-[15px]"
        }`}
      >
        {question.question}
      </h3>
    </div>
  );
}

function QuestionPreviewBlock({
  preview,
  label,
  dimmed = false,
  footer,
}: {
  preview: string;
  label?: string;
  dimmed?: boolean;
  footer?: ReactNode;
}) {
  return (
    <div
      className={`min-w-0 overflow-hidden rounded-xl border ${
        dimmed
          ? "border-border bg-muted text-muted-foreground"
          : "border-border/70 bg-foreground/[0.03] text-foreground"
      }`}
    >
      {label && (
        <div className="truncate border-b border-border/60 bg-foreground/[0.025] px-3 py-1.5 text-xs font-medium text-muted-foreground">
          {label}
        </div>
      )}
      <pre className="max-h-60 overflow-auto whitespace-pre-wrap break-words px-3 py-2.5 font-mono text-xs leading-5">
        {preview}
      </pre>
      {footer}
    </div>
  );
}

function QuestionOptions({
  question,
  selected,
  disabled,
  autoAdvance = true,
  embedded = false,
  failedLabel,
  outcomeLabel,
  outcome,
  showChecking = false,
  t,
  onPick,
  children,
}: {
  question: Pick<Question, "question" | "multiSelect" | "options">;
  selected?: readonly string[];
  disabled: boolean;
  autoAdvance?: boolean;
  embedded?: boolean;
  failedLabel?: string;
  outcomeLabel?: string;
  outcome?: "checking" | "unconfirmed";
  showChecking?: boolean;
  t: InteractionCardCopy;
  onPick?: (label: string) => void;
  children?: ReactNode;
}) {
  if (!question.options.length && !children) return null;
  return (
    <div role="group" aria-label={question.question} className={questionGroup}>
      {question.options.map((option, optionIndex) => {
        const checked = selected?.includes(option.label) ?? false;
        const isFailed = failedLabel === option.label;
        const isOutcomeOption = outcome !== undefined && outcomeLabel === option.label;
        const { label, recommended } = splitRecommendedOptionLabel(option.label);
        return (
          <button
            key={option.label}
            type="button"
            role={question.multiSelect ? "checkbox" : undefined}
            aria-checked={question.multiSelect ? checked : undefined}
            aria-pressed={question.multiSelect ? undefined : checked}
            aria-label={recommended ? `${label} · ${t.recommended}` : label}
            disabled={disabled}
            data-question-option
            data-session-disabled-action={disabled || undefined}
            tabIndex={disabled ? -1 : undefined}
            className={`${questionOptionBase} ${embedded ? "py-2" : "py-2.5"} ${
              isFailed
                ? "bg-destructive/[0.06] enabled:hover:bg-destructive/[0.09] dark:bg-destructive/[0.11] dark:enabled:hover:bg-destructive/[0.15]"
                : checked || isOutcomeOption
                  ? "bg-primary/[0.055] dark:bg-primary/[0.12]"
                  : "enabled:hover:bg-foreground/[0.04]"
            }`}
            onClick={(event) => {
              if (!question.multiSelect && autoAdvance)
                event.currentTarget.closest<HTMLElement>('[role="region"]')?.focus();
              onPick?.(option.label);
            }}
          >
            {question.multiSelect ? (
              <span
                aria-hidden="true"
                className="mt-px inline-flex size-5 shrink-0 items-center justify-center"
              >
                <span
                  className={`inline-flex size-4 items-center justify-center rounded-[5px] border-[1.5px] ${
                    checked ? "border-primary bg-primary text-primary-foreground" : "border-border"
                  }`}
                >
                  {checked && <Icon name="check" className="size-[11px]" />}
                </span>
              </span>
            ) : (
              <span
                aria-hidden="true"
                className={`${questionNumber} ${
                  isFailed
                    ? "border-destructive/55 bg-background text-destructive-text"
                    : checked || isOutcomeOption
                      ? "border-primary bg-primary font-semibold text-primary-foreground"
                      : inactiveQuestionNumber
                }`}
              >
                {optionIndex + 1}
              </span>
            )}
            <span className="min-w-0 flex-1 break-words">
              <span className="text-[13.5px] font-medium leading-[22px]">{label}</span>
              {recommended && (
                <span className="ml-1.5 inline-flex h-[18px] items-center rounded-[5px] bg-primary/10 px-1.5 align-middle text-[11px] font-semibold leading-none text-primary-text">
                  {t.recommended}
                </span>
              )}
              {option.description && (
                <span className="mt-0.5 block text-[12.5px] leading-[1.48] text-muted-foreground">
                  {option.description}
                </span>
              )}
            </span>
            {isFailed ? (
              <InlineFailure text={t.sendFailed} icon="retry" className="ml-auto" />
            ) : isOutcomeOption && outcome ? (
              <InlineOutcome
                outcome={outcome}
                showChecking={showChecking}
                t={t}
                className="ml-auto"
              />
            ) : (
              !checked &&
              !question.multiSelect &&
              autoAdvance &&
              !disabled &&
              onPick && (
                <Icon
                  name="arrow"
                  className="mt-1 size-3.5 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100"
                />
              )
            )}
          </button>
        );
      })}
      {children}
    </div>
  );
}

function AnsweredOptions({
  question,
}: {
  question: ConversationQuestionnaire["questions"][number];
}) {
  if (!question.options.length) return null;
  return (
    <ul className="divide-y divide-border/50 overflow-hidden rounded-[10px] border border-border/60 bg-background">
      {question.options.map((option) => {
        const selected = question.answer?.selected.includes(option.label);
        return (
          <li
            key={option.label}
            data-selected={selected || undefined}
            className={`flex items-start gap-2.5 px-3 py-2 ${
              selected
                ? "bg-foreground/[0.038] text-foreground dark:bg-foreground/[0.055]"
                : "text-muted-foreground"
            }`}
          >
            <span className="mt-0.5 size-4 shrink-0">
              {selected && <Icon name="check" className="size-4" />}
            </span>
            <div className="min-w-0 break-words text-[13px]">
              <p className={selected ? "font-medium" : undefined}>
                {splitRecommendedOptionLabel(option.label).label}
              </p>
              {option.description && (
                <p
                  className={`mt-0.5 text-xs ${selected ? "text-muted-foreground" : "text-muted-foreground/75"}`}
                >
                  {option.description}
                </p>
              )}
            </div>
          </li>
        );
      })}
    </ul>
  );
}

export function HistoryQuestionCard({
  questionnaire,
  locale,
  surface,
  attachments,
  terminalOwned = false,
  terminalNotice,
  terminalAction,
  hidden = false,
  pager,
  onCollapse,
}: {
  questionnaire: ConversationQuestionnaire;
  locale: string;
  surface?: SessionSurface;
  attachments?: ReactNode;
  terminalOwned?: boolean;
  terminalNotice?: InteractionNotice;
  terminalAction?: ReactNode;
} & Partial<Pick<FrameProps, "hidden" | "pager" | "onCollapse">>) {
  const t = interactionCardCopy(locale as InteractionLocale, surface);
  const noteSeparator =
    locale === "zh-CN" || locale === "zh-Hant" || locale === "ja-JP" ? "：" : ": ";
  const id = useId();
  const { status, questions, imageQuestionId } = questionnaire;
  const [expanded, setExpanded] = useState(false);
  const label =
    status === "answered"
      ? t.answeredQuestion
      : status === "pending"
        ? t.waitingAnswer
        : t.question;
  const frameTone: FrameTone = terminalOwned
    ? "terminal"
    : status === "answered"
      ? "done"
      : "active";
  const details = (
    <>
      <div className="space-y-3.5">
        {questions.map((question, index) => {
          const { answer } = question;
          const previews = answer?.preview
            ? [answer.preview]
            : question.options.flatMap((option) =>
                option.preview && answer?.selected.includes(option.label) ? [option.preview] : [],
              );
          const headingId = `${id}-${index}`;
          return (
            <section key={question.id} aria-labelledby={headingId} className="min-w-0 space-y-2">
              <QuestionPrompt question={question} id={headingId} history />
              {status === "answered" ? (
                <AnsweredOptions question={question} />
              ) : (
                <QuestionOptions question={question} selected={answer?.selected} disabled t={t} />
              )}
              {answer?.custom !== undefined && (
                <div className="flex items-start gap-2.5 rounded-xl border border-ring/25 bg-[var(--primary-selected-bg,var(--accent))]/55 px-3 py-2.5 text-sm leading-6 text-foreground">
                  <Icon
                    name="pencil"
                    className="mt-1 size-3.5 shrink-0 text-accent-foreground/80"
                  />
                  <p className="min-w-0 flex-1 whitespace-pre-wrap break-words">{answer.custom}</p>
                </div>
              )}
              {(() => {
                const uniquePreviews = [...new Set(previews)];
                const noteFooter = answer?.notes ? (
                  <div className="flex items-start gap-2 border-t border-border/60 bg-background px-3 py-2 text-xs leading-5 text-foreground">
                    <span className="shrink-0 font-medium text-muted-foreground">{t.note}</span>
                    <p className="min-w-0 flex-1 whitespace-pre-wrap break-words">{answer.notes}</p>
                  </div>
                ) : undefined;
                if (uniquePreviews.length)
                  return uniquePreviews.map((preview, previewIndex) => (
                    <QuestionPreviewBlock
                      key={preview}
                      preview={preview}
                      footer={previewIndex === uniquePreviews.length - 1 ? noteFooter : undefined}
                    />
                  ));
                return (
                  answer?.notes && (
                    <div className="flex items-start gap-2 rounded-xl border border-border/70 bg-foreground/[0.025] px-3 py-2 text-xs leading-5 text-foreground">
                      <span className="shrink-0 font-medium text-muted-foreground">{t.note}</span>
                      <p className="min-w-0 flex-1 whitespace-pre-wrap break-words">
                        {answer.notes}
                      </p>
                    </div>
                  )
                );
              })()}
              {imageQuestionId === question.id && attachments && (
                <div className="pt-0.5">{attachments}</div>
              )}
            </section>
          );
        })}
      </div>
      {!questions.some((question) => question.id === imageQuestionId) && attachments && (
        <div className="pt-0.5">{attachments}</div>
      )}
      {terminalOwned && <TerminalHandoverBar notice={terminalNotice} action={terminalAction} />}
    </>
  );
  return (
    <Frame
      t={t}
      icon={terminalOwned ? "terminal" : "question"}
      label={label}
      heading={label}
      headingTone="kind"
      frameTone={frameTone}
      questionVariant={status === "answered" ? "answered" : "history"}
      badge={
        terminalOwned && (
          <span className="shrink-0 text-xs text-muted-foreground">{t.terminalOccupied}</span>
        )
      }
      hidden={hidden}
      pager={pager}
      onCollapse={onCollapse}
    >
      {status === "answered" ? (
        <Collapsible.Root open={expanded} onOpenChange={setExpanded}>
          <Collapsible.Trigger className="group block w-full rounded-sm text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
            <span className="flex items-center gap-[7px] text-xs font-medium text-muted-foreground group-hover:text-foreground">
              <Icon
                name="check"
                className="size-3.5 text-emerald-600/80 dark:text-emerald-400/80"
              />
              {label}
              <Icon
                name="right"
                className={`ml-auto size-3.5 motion-safe:transition-transform motion-safe:duration-[180ms] ${expanded ? "rotate-90" : ""}`}
              />
            </span>
            {!expanded && (
              <span className="mt-2 grid gap-1.5 pl-[21px]">
                {questions.map(({ id, question, header, answer }) => {
                  const selections = (answer?.selected ?? []).map(
                    (option) => splitRecommendedOptionLabel(option).label,
                  );
                  if (answer?.custom) selections.push(`“${answer.custom}”`);
                  return (
                    <span
                      className="grid grid-cols-[clamp(64px,23%,120px)_minmax(0,1fr)] gap-2"
                      key={id}
                    >
                      <span className="truncate text-[12.5px] text-muted-foreground">
                        {header || question}
                      </span>
                      <span className="truncate text-[13px] font-medium">
                        {selections.join(t.listSeparator)}
                        {answer?.notes && (
                          <span className="font-normal text-muted-foreground">
                            {selections.length ? " · " : ""}
                            {t.note}
                            {noteSeparator}
                            {answer.notes}
                          </span>
                        )}
                      </span>
                    </span>
                  );
                })}
              </span>
            )}
          </Collapsible.Trigger>
          <Collapsible.Panel className="h-[var(--collapsible-panel-height)] overflow-hidden motion-safe:transition-[height] motion-safe:duration-[180ms] motion-safe:ease-out data-starting-style:h-0 data-ending-style:h-0">
            <div className="mt-2.5 border-t border-border/50 pt-2.5">{details}</div>
          </Collapsible.Panel>
        </Collapsible.Root>
      ) : (
        details
      )}
    </Frame>
  );
}

function answersFor(
  questions: Question[],
  choices: Record<string, string[]>,
  custom: Record<string, string>,
): Record<string, string[]> {
  return Object.fromEntries(
    questions.map((q) => {
      const typed = ownValue(custom, q.id) ?? "";
      const own = ownValue(choices, q.id) ?? [];
      const written = typed.trim() ? (q.isSecret || q.secret ? typed : typed.trim()) : undefined;
      return [
        q.id,
        q.multiSelect
          ? [...own, ...(written !== undefined ? [written] : [])]
          : written !== undefined
            ? [written]
            : own.slice(0, 1),
      ];
    }),
  );
}

function withoutKey<T>(values: Record<string, T>, key: string): Record<string, T> {
  return Object.fromEntries(Object.entries(values).filter(([entry]) => entry !== key));
}

export function QuestionCard({
  item,
  t,
  embedded,
  locale,
  hidden,
  busy,
  sending,
  failure,
  onClearFailure,
  terminalAction,
  pager,
  onCollapse,
  onAnswer,
}: {
  item: QuestionDockItem;
  t: InteractionCardCopy;
  embedded: boolean;
  locale: InteractionLocale;
  hidden: boolean;
  busy: boolean;
  sending: boolean;
  failure?: string;
  onClearFailure?: () => void;
  terminalAction?: ReactNode;
  pager: FrameProps["pager"];
  onCollapse: () => void;
  onAnswer: (answers: Record<string, string[]>, answerNotes?: Record<string, string>) => void;
}) {
  const request = item.request;
  const answerable = supportedQuestionRequest(request);
  const viewable =
    answerable || ((!!item.terminalOwned || !!item.readOnly) && observedQuestionRequest(request));
  const questions = viewable ? request.questions : [];
  const [index, setIndex] = useState(0);
  const [choices, setChoices] = useState<Record<string, string[]>>({});
  const [custom, setCustom] = useState<Record<string, string>>({});
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [revealedQuestion, setRevealedQuestion] = useState<string>();
  const [lastSubmission, setLastSubmission] = useState<{
    mode: "direct" | "submit";
    questionId?: string;
    optionLabel?: string;
  }>();
  const inputId = useId();
  const customInput = useRef<HTMLInputElement>(null);
  const staleLabel = resolveInteractionStaleLabel(
    item.stale,
    item.notice,
    item.outcome,
    item.terminalOwned,
    t,
  );
  const inlineOutcome =
    !staleLabel && (item.outcome === "checking" || item.outcome === "unconfirmed")
      ? item.outcome
      : undefined;
  const showChecking = useDelayedBusy(inlineOutcome === "checking");
  const locked =
    !answerable || !item.enabled || busy || sending || Boolean(staleLabel) || Boolean(item.outcome);
  const notesSupported = item.answerNotes === true;
  const showSending = useDelayedBusy(sending);
  useEffect(() => {
    if (!answerable || !notesSupported || (!item.enabled && !busy && !sending)) setNotes({});
  }, [answerable, notesSupported, item.enabled, busy, sending]);
  const q = questions[Math.min(index, Math.max(0, questions.length - 1))];
  const answers = answersFor(questions, choices, custom);
  const checkProblem = (nextAnswers: Record<string, string[]>, nextNotes: Record<string, string>) =>
    answerProblem(
      request,
      nextAnswers,
      item.answerContext,
      locale,
      notesSupported ? nextNotes : undefined,
    );
  const problem = answerable ? checkProblem(answers, notes) : undefined;
  const answered = (question: Question) => (answers[question.id] ?? []).length > 0;
  const complete =
    answerable &&
    questions.length > 0 &&
    questions.every(
      (question) =>
        answered(question) && (question.multiSelect || answers[question.id].length === 1),
    );
  const last = index >= questions.length - 1;
  const secret = !!q && (q.isSecret || q.secret);
  const reveal = !!q && revealedQuestion === q.id;
  const typed = q ? (ownValue(custom, q.id) ?? "") : "";
  const questionHasPreview =
    !!q && !q.multiSelect && q.options.some((option) => Boolean(option.preview));
  const selectedLabels = q ? (ownValue(choices, q.id) ?? []) : [];
  const selectedPreviewOption =
    q && !q.multiSelect && !typed.trim() && selectedLabels.length === 1
      ? q.options.find((option) => option.label === selectedLabels[0] && Boolean(option.preview))
      : undefined;
  const readOnlyPreviews =
    q && (!answerable || !!item.readOnly)
      ? q.options.filter((option): option is Question["options"][number] & { preview: string } =>
          Boolean(option.preview),
        )
      : [];
  const multiSelectPreviews =
    q && q.multiSelect && answerable && !item.readOnly
      ? q.options.filter(
          (option): option is Question["options"][number] & { preview: string } =>
            Boolean(option.preview) && selectedLabels.includes(option.label),
        )
      : [];
  const hasActivePreview =
    !!selectedPreviewOption || readOnlyPreviews.length > 0 || multiSelectPreviews.length > 0;
  const submit = (
    nextAnswers: Record<string, string[]>,
    nextNotes: Record<string, string>,
    submission: { mode: "direct" | "submit"; questionId?: string; optionLabel?: string } = {
      mode: "submit",
    },
  ) => {
    if (locked) return;
    setLastSubmission(submission);
    const cleanNotes = notesSupported
      ? sanitizedAnswerNotes(request, nextAnswers, nextNotes)
      : undefined;
    onAnswer(nextAnswers, cleanNotes);
    // A secret answer must not linger in the page once it has left.
    if (questions.some((question) => question.isSecret || question.secret)) {
      setCustom({});
      setChoices({});
      setNotes({});
    }
  };
  const advance = (
    nextChoices: Record<string, string[]>,
    nextCustom: Record<string, string>,
    nextNotes: Record<string, string> = notes,
    submission?: { mode: "direct" | "submit"; questionId?: string; optionLabel?: string },
  ) => {
    if (locked) return;
    const nextAnswers = answersFor(questions, nextChoices, nextCustom);
    if (!last) {
      setIndex(index + 1);
      return;
    }
    const missing = questions.findIndex((question) => !(nextAnswers[question.id] ?? []).length);
    if (missing >= 0) setIndex(missing);
    else if (!checkProblem(nextAnswers, nextNotes)) submit(nextAnswers, nextNotes, submission);
  };
  const pick = (label: string) => {
    if (locked || !q) return;
    onClearFailure?.();
    if (q.multiSelect) {
      const current = ownValue(choices, q.id) ?? [];
      setChoices({
        ...choices,
        [q.id]: current.includes(label)
          ? current.filter((value) => value !== label)
          : [...current, label],
      });
      return;
    }
    const previousChoice = ownValue(choices, q.id)?.[0];
    const nextChoices = { ...choices, [q.id]: [label] };
    const nextCustom = { ...custom, [q.id]: "" };
    const nextNotes = previousChoice === label ? notes : withoutKey(notes, q.id);
    setChoices(nextChoices);
    setCustom(nextCustom);
    if (previousChoice !== label) setNotes(nextNotes);
    if (questionHasPreview) return;
    advance(nextChoices, nextCustom, nextNotes, {
      mode: last && questions.length === 1 ? "direct" : "submit",
      questionId: q.id,
      optionLabel: label,
    });
  };
  const canContinue = answerable && !!q && answered(q) && !problem && (last ? complete : true);
  const multiple = questions.length > 1;
  const heading = (
    <div className="flex min-w-0 items-center justify-between gap-2">
      {multiple && questions.some((question) => question.header) ? (
        <div className="flex min-w-0 flex-1 gap-1 overflow-x-auto">
          {questions.map((question, position) => (
            <button
              key={question.id}
              type="button"
              aria-current={position === index ? "step" : undefined}
              disabled={busy || sending}
              onClick={() => setIndex(position)}
              className={`inline-flex h-6 max-w-[12rem] shrink-0 items-center gap-1 rounded-[7px] px-2.5 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring ${
                position === index ? "bg-muted font-semibold text-foreground" : "hover:bg-muted"
              }`}
            >
              {answered(question) && (
                <Icon
                  name="check"
                  className="size-[11px] text-emerald-600/80 dark:text-emerald-400/80"
                />
              )}
              <span className="truncate">{question.header || question.question}</span>
            </button>
          ))}
        </div>
      ) : (
        <span>{q && !multiple ? q.header : t.question}</span>
      )}
      <span className="ml-auto flex shrink-0 items-center gap-1 tabular-nums">
        {q?.multiSelect && <span>{t.multiSelectTag}</span>}
        {q?.multiSelect && multiple && <span aria-hidden="true">·</span>}
        {multiple && (
          <span>
            {Math.min(index, questions.length - 1) + 1}/{questions.length}
          </span>
        )}
      </span>
    </div>
  );
  const showFailure = Boolean(failure) && !staleLabel && !item.outcome;
  const directTargetOption =
    q &&
    !q.multiSelect &&
    !questionHasPreview &&
    !typed.trim() &&
    lastSubmission?.mode === "direct" &&
    lastSubmission.questionId === q.id &&
    lastSubmission.optionLabel &&
    q.options.some((option) => option.label === lastSubmission.optionLabel)
      ? lastSubmission.optionLabel
      : undefined;
  const directFailedLabel = showFailure ? directTargetOption : undefined;
  const directOutcomeLabel = inlineOutcome ? directTargetOption : undefined;
  // Observed terminal questions report allowCustom=false even though Claude Code offers a free-text option.
  const showCustomInput =
    !!q && (q.allowCustom || !q.options.length || (!!item.terminalOwned && !answerable));
  const customInputNumber =
    showCustomInput && !q.multiSelect && q.options.length ? q.options.length + 1 : undefined;
  const textInput = showCustomInput && q && (
    <input
      id={inputId}
      ref={customInput}
      type={secret && !reveal ? "password" : "text"}
      autoComplete={secret ? "new-password" : "off"}
      spellCheck={secret ? false : undefined}
      maxLength={MAX_ANSWER_LENGTH}
      disabled={locked}
      tabIndex={locked ? -1 : undefined}
      aria-label={`${q.question} · ${q.options.length ? t.otherPlaceholder : t.replyPlaceholder}`}
      placeholder={q.options.length ? t.otherPlaceholder : t.replyPlaceholder}
      value={typed}
      onChange={(event) => {
        if (locked) return;
        onClearFailure?.();
        const value = event.target.value;
        setCustom({ ...custom, [q.id]: value });
        if (!q.multiSelect && value.trim()) {
          setChoices({ ...choices, [q.id]: [] });
          setNotes(withoutKey(notes, q.id));
        }
      }}
      onKeyDown={(event) => {
        if (locked) return;
        if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
        event.preventDefault();
        if (canContinue) advance(choices, custom, notes);
      }}
      className="min-w-0 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground disabled:cursor-default disabled:text-muted-foreground"
    />
  );
  const browsingLockedPages = locked && questions.length > 1;
  const optionsNode = q && (
    <QuestionOptions
      question={q}
      selected={ownValue(choices, q.id)}
      disabled={locked}
      t={t}
      embedded={embedded}
      autoAdvance={!questionHasPreview}
      failedLabel={directFailedLabel}
      outcomeLabel={directOutcomeLabel}
      outcome={inlineOutcome}
      showChecking={showChecking}
      onPick={locked ? undefined : pick}
    >
      {textInput && (
        <div
          className={`group flex min-w-0 items-center gap-2.5 px-3.5 focus-within:bg-primary/[0.055] dark:focus-within:bg-primary/[0.12] ${
            embedded ? "py-2" : "py-2.5"
          } ${locked ? "bg-muted" : ""}`}
        >
          {q.options.length > 0 && (
            <span
              className={`relative ${
                q.multiSelect
                  ? "inline-flex size-5 shrink-0 items-center justify-center text-muted-foreground"
                  : `${questionNumber} ${inactiveQuestionNumber}`
              }`}
              aria-hidden="true"
            >
              {customInputNumber && (
                <span className="group-focus-within:invisible">{customInputNumber}</span>
              )}
              <Icon
                name="pencil"
                className={
                  q.multiSelect
                    ? "size-[13px]"
                    : "absolute size-[13px] opacity-0 group-focus-within:opacity-100"
                }
              />
            </span>
          )}
          {textInput}
          {secret && (
            <button
              type="button"
              disabled={locked}
              tabIndex={locked ? -1 : undefined}
              className={ghostIcon}
              aria-label={reveal ? t.hideSecret : t.showSecret}
              onClick={() => setRevealedQuestion(reveal ? undefined : q.id)}
            >
              <Icon name={reveal ? "eye-off" : "eye"} />
            </button>
          )}
        </div>
      )}
    </QuestionOptions>
  );
  const noticeTone = item.notice?.tone;
  const terminalNotice =
    noticeTone === "pending" || noticeTone === "done" || noticeTone === "danger"
      ? item.notice
      : undefined;
  return (
    <Frame
      t={t}
      icon="question"
      label={t.waitingAnswer}
      heading={heading}
      headingTone="kind"
      frameTone={item.terminalOwned ? "terminal" : "active"}
      stale={Boolean(staleLabel)}
      questionVariant={embedded ? "embedded" : "session"}
      badge={
        item.terminalOwned ? (
          <span className="shrink-0 text-xs text-muted-foreground">{t.terminalOccupied}</span>
        ) : staleLabel ? (
          <StalePill text={staleLabel} />
        ) : undefined
      }
      pager={pager}
      onCollapse={staleLabel ? undefined : onCollapse}
      hidden={hidden}
      onKeyDown={(event) => {
        if (locked || event.nativeEvent.isComposing) return;
        const target = event.target as HTMLElement;
        if (!q || target.closest("input, textarea")) return;
        if (/^[1-9]$/.test(event.key)) {
          if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
          const number = Number(event.key);
          const option = q.options[number - 1];
          if (option) {
            event.preventDefault();
            event.currentTarget.focus();
            pick(option.label);
          } else if (number === customInputNumber) {
            event.preventDefault();
            customInput.current?.focus();
          }
        } else if ((event.key === "ArrowDown" || event.key === "ArrowUp") && !item.outcome) {
          const options = Array.from(
            event.currentTarget.querySelectorAll<HTMLButtonElement>(
              "button[data-question-option]:enabled",
            ),
          );
          if (!options.length) return;
          const focused = options.indexOf(target as HTMLButtonElement);
          if (focused < 0 && target !== event.currentTarget) return;
          event.preventDefault();
          const next =
            event.key === "ArrowDown"
              ? focused + 1
              : focused < 0
                ? options.length - 1
                : focused - 1;
          options[(next + options.length) % options.length].focus();
        }
      }}
    >
      {!viewable || !q ? (
        <>
          {(!item.terminalOwned || !terminalNotice) && (
            <NoticeLine
              notice={
                (!item.terminalOwned && item.notice) || {
                  tone: "neutral",
                  text: t.unavailableQuestion,
                }
              }
            />
          )}
          {item.terminalOwned && (
            <TerminalHandoverBar notice={terminalNotice} action={terminalAction} />
          )}
        </>
      ) : (
        <>
          <QuestionPrompt question={{ question: q.question }} />
          {!item.terminalOwned &&
            !staleLabel &&
            !item.outcome &&
            item.notice &&
            item.notice.tone !== "lock" && <NoticeLine notice={item.notice} />}
          <div
            className={`min-h-0 overflow-y-auto ${staleLabel ? "pointer-events-none opacity-45" : ""}`}
          >
            {hasActivePreview ? (
              <div className="grid min-w-0 grid-cols-1 gap-3 @[36rem]:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)] @[36rem]:items-start">
                {optionsNode}
                <div className="min-w-0 space-y-2">
                  {selectedPreviewOption?.preview && (
                    <QuestionPreviewBlock
                      preview={selectedPreviewOption.preview}
                      label={splitRecommendedOptionLabel(selectedPreviewOption.label).label}
                      dimmed={locked}
                      footer={
                        notesSupported && answerable && !item.readOnly ? (
                          <div
                            className={
                              locked
                                ? "flex min-w-0 cursor-default items-center gap-2 border-t border-border bg-muted px-3 py-2"
                                : "flex min-w-0 items-center gap-2 border-t border-border/60 bg-background px-3 py-2 transition-colors focus-within:bg-background focus-within:ring-2 focus-within:ring-inset focus-within:ring-ring/35"
                            }
                          >
                            <span className="shrink-0 text-xs font-medium text-muted-foreground">
                              {t.note}
                            </span>
                            <input
                              type="text"
                              autoComplete="off"
                              maxLength={MAX_ANSWER_BYTES}
                              disabled={locked}
                              tabIndex={locked ? -1 : undefined}
                              aria-label={`${q.question} · ${t.notePlaceholder}`}
                              placeholder={t.notePlaceholder}
                              value={ownValue(notes, q.id) ?? ""}
                              onChange={(event) => {
                                if (locked) return;
                                setNotes({ ...notes, [q.id]: event.target.value });
                              }}
                              onKeyDown={(event) => {
                                if (locked) return;
                                if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
                                event.preventDefault();
                                if (canContinue) advance(choices, custom, notes);
                              }}
                              className="min-w-0 flex-1 bg-transparent text-xs leading-5 text-foreground outline-none placeholder:text-muted-foreground disabled:cursor-default disabled:text-muted-foreground"
                            />
                          </div>
                        ) : undefined
                      }
                    />
                  )}
                  {readOnlyPreviews.map((option) => (
                    <QuestionPreviewBlock
                      key={option.label}
                      preview={option.preview}
                      label={splitRecommendedOptionLabel(option.label).label}
                      dimmed
                    />
                  ))}
                  {multiSelectPreviews.map((option) => (
                    <QuestionPreviewBlock
                      key={option.label}
                      preview={option.preview}
                      label={splitRecommendedOptionLabel(option.label).label}
                      dimmed={locked}
                    />
                  ))}
                </div>
              </div>
            ) : (
              optionsNode
            )}
          </div>
          <div
            className={`flex shrink-0 items-center justify-between gap-2 ${staleLabel ? "pointer-events-none opacity-45" : ""}`}
          >
            {index > 0 && (
              <button
                type="button"
                className="h-8 rounded-full border border-border/80 bg-background px-3.5 text-[13px] font-medium transition-colors enabled:hover:bg-foreground/[0.04] disabled:text-muted-foreground"
                disabled={busy || sending || Boolean(staleLabel)}
                onClick={() => {
                  onClearFailure?.();
                  setIndex(index - 1);
                }}
              >
                {t.back}
              </button>
            )}
            {browsingLockedPages && !last ? (
              <button
                type="button"
                className="ml-auto h-8 rounded-full border border-border/80 bg-background px-3.5 text-[13px] font-medium transition-colors enabled:hover:bg-foreground/[0.04] disabled:text-muted-foreground"
                disabled={busy || sending || Boolean(staleLabel)}
                onClick={() => setIndex(index + 1)}
              >
                {t.nextQuestion}
              </button>
            ) : (
              <div className="ml-auto flex items-center gap-2.5">
                {showFailure && !directFailedLabel && (
                  <InlineFailure text={t.sendFailed} icon="alert" />
                )}
                {inlineOutcome && !directOutcomeLabel && (
                  <InlineOutcome outcome={inlineOutcome} showChecking={showChecking} t={t} />
                )}
                <button
                  type="button"
                  tabIndex={locked ? -1 : undefined}
                  className="inline-flex h-8 items-center gap-1.5 rounded-full bg-primary px-3.5 text-[13px] font-medium text-primary-foreground transition-opacity enabled:hover:opacity-90 disabled:cursor-default disabled:bg-muted disabled:text-muted-foreground"
                  disabled={locked || !canContinue}
                  onClick={() => advance(choices, custom, notes)}
                >
                  {showSending && <span aria-hidden="true" className={spinner} />}
                  {last ? t.send : t.nextQuestion}
                </button>
              </div>
            )}
          </div>
          {problem && (
            <p role="alert" className="text-xs text-destructive-text">
              {problem}
            </p>
          )}
          {item.terminalOwned && (!answerable || !item.enabled || !!item.notice) && (
            <TerminalHandoverBar notice={terminalNotice} action={terminalAction} />
          )}
        </>
      )}
    </Frame>
  );
}
