import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { t } from "./i18n/index.ts";
import { matchesQuery, paletteSections, type PaletteEntry, type PaletteSectionId } from "./palette-sections.ts";
import { terminalShortcutKeys, useShortcutHelp, type ShortcutGroup } from "./shortcuts.ts";
import { useTypingAidAttributes } from "./typing-aids.ts";

const sectionHeadings: Record<PaletteSectionId, string> = {
  waiting: t.shell.sidebar.waitingForYou,
  recent: t.shell.palette.recent,
  actions: t.shell.palette.actions,
  startedByAgents: t.shell.palette.startedByAgents,
};

/** A dialog that closes on a press outside it, and on Escape where `closesOnEscape` says so and nothing in it took the key first. */
export function Modal({ label, className, onClose, closesOnEscape = false, children }: { label: string; className: string; onClose: () => void; closesOnEscape?: boolean; children: ReactNode }) {
  useEffect(() => {
    if (!closesOnEscape) return;
    const closeOnEscape = (event: globalThis.KeyboardEvent) => event.key === "Escape" && !event.defaultPrevented && onClose();
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [closesOnEscape, onClose]);
  return (
    <div className="modal-backdrop" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <div className={`modal ${className}`} role="dialog" aria-label={label}>
        {children}
      </div>
    </div>
  );
}

const keepFocusInSearch = (event: MouseEvent) => event.preventDefault();

export function Palette({ entries, openConversationId, onClose }: { entries: PaletteEntry[]; openConversationId: string | null; onClose: () => void }) {
  const [query, setQuery] = useState("");
  const typingAidAttributes = useTypingAidAttributes();
  const [highlighted, setHighlighted] = useState(0);
  const sections = useMemo(() => paletteSections(entries, query, openConversationId), [entries, query, openConversationId]);
  const options = sections.flatMap((section) => section.entries);
  const list = useRef<HTMLUListElement>(null);
  useEffect(() => setHighlighted(0), [query]);
  useEffect(() => {
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [highlighted]);

  const run = (entry: PaletteEntry | undefined) => {
    if (!entry) return;
    onClose();
    entry.run();
  };
  const move = (step: number) => setHighlighted((index) => Math.min(Math.max(index + step, 0), options.length - 1));
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    const step = event.key === "ArrowDown" || (event.ctrlKey && event.key === "n") ? 1 : event.key === "ArrowUp" || (event.ctrlKey && event.key === "p") ? -1 : 0;
    if (step) {
      event.preventDefault();
      move(step);
    } else if (event.key === "Enter") {
      event.preventDefault();
      run(options[highlighted]);
    } else if (event.key === "Escape") {
      onClose();
    }
  };
  const option = (entry: PaletteEntry) => {
    const isHighlighted = entry === options[highlighted];
    const rightSide = [entry.detail, entry.aside].filter(Boolean).join(" · ");
    return (
      <div
        key={entry.id}
        role="option"
        aria-selected={isHighlighted}
        className={`${entry.kind} ${isHighlighted ? "highlighted" : ""}`}
        onMouseMove={() => setHighlighted(options.indexOf(entry))}
        onClick={() => run(entry)}
      >
        {entry.dot}
        <span className="entry-label">{entry.label}</span>
        {rightSide && <span className="entry-detail">{rightSide}</span>}
      </div>
    );
  };

  return (
    <Modal label={t.shell.palette.label} className="palette" onClose={onClose}>
      <input
        {...typingAidAttributes}
        autoFocus
        aria-label={t.shell.palette.searchLabel}
        placeholder={t.shell.palette.placeholder}
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={onKeyDown}
      />
      <ul ref={list} role="listbox" aria-label={t.shell.palette.results}>
        {sections.map((section) => (
          <li key={section.id} role="group" aria-labelledby={`palette-${section.id}`}>
            <div id={`palette-${section.id}`} className="palette-heading" onMouseDown={keepFocusInSearch}>
              {sectionHeadings[section.id]}
            </div>
            {section.entries.map(option)}
          </li>
        ))}
        {options.length === 0 && <li className="none">{t.shell.palette.nothingMatches}</li>}
      </ul>
    </Modal>
  );
}

/** The groups' shortcuts whose keys or action hold every word of the query, leaving out a group with none. */
export const shortcutsMatching = (query: string, groups: ShortcutGroup[]) =>
  groups
    .map(({ title, shortcuts }) => ({ title, shortcuts: shortcuts.filter(({ keys, action }) => matchesQuery(query, { label: action, detail: `${keys} ${title}` })) }))
    .filter(({ shortcuts }) => shortcuts.length > 0);

export function ShortcutHelp({ onClose, onCustomize }: { onClose: () => void; onCustomize?: () => void }) {
  const [query, setQuery] = useState("");
  const typingAidAttributes = useTypingAidAttributes();
  const words = t.shell.shortcuts;
  const helpGroups = useShortcutHelp();
  useEffect(() => {
    const closeOnEscape = (event: globalThis.KeyboardEvent) => event.key === "Escape" && onClose();
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [onClose]);
  const groups = shortcutsMatching(query, helpGroups);
  return (
    <Modal label={words.title} className="shortcut-help" onClose={onClose}>
      <header>
        <h2>{words.title}</h2>
        <button className="icon" title={t.shell.close} aria-label={t.shell.close} onClick={onClose}>
          ×
        </button>
      </header>
      <input {...typingAidAttributes} autoFocus type="text" className="shortcut-filter" aria-label={words.filter} placeholder={words.filter} value={query} onChange={(event) => setQuery(event.target.value)} />
      {groups.map(({ title, shortcuts }) => (
        <section key={title} aria-label={title}>
          <h3>{title}</h3>
          <table>
            <tbody>
              {shortcuts.map(({ keys, action }) => (
                <tr key={action}>
                  <td>
                    <kbd>{keys}</kbd>
                  </td>
                  <td>{action}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      ))}
      {groups.length === 0 && <p className="hint">{words.noMatch(query)}</p>}
      <p className="hint">{words.workInCanvas}</p>
      {terminalShortcutKeys() && <p className="hint">{words.chromeKeeps}</p>}
      {onCustomize && (
        <p className="shortcut-help-footer">
          <button type="button" className="link" onClick={onCustomize}>
            {words.customize}
          </button>
        </p>
      )}
    </Modal>
  );
}
