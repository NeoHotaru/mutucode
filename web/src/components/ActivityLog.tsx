import { memo, useState } from 'react';
import {
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  FilePenLine,
  FileText,
  Loader2,
  Search,
  Terminal,
  Wrench,
  X,
} from 'lucide-react';
import type { ActivityKind, AppSettings, ToolActivity } from '../../../shared/types';
import { useI18n } from '../i18n';
import { cn } from '../lib/cn';
import { useSettings } from '../settings';

const KIND_ICON: Record<ActivityKind, typeof Terminal> = {
  command: Terminal,
  read: FileText,
  edit: FilePenLine,
  search: Search,
  thinking: Brain,
  tool: Wrench,
};

function ActivityRow({
  item,
  thinkingDisplay,
  onOpenFile,
}: {
  item: ToolActivity;
  thinkingDisplay: AppSettings['thinkingDisplay'];
  onOpenFile?: (path: string) => void;
}) {
  const { t } = useI18n();
  const [userToggled, setUserToggled] = useState<boolean | null>(null);
  const Icon = KIND_ICON[item.kind] ?? Wrench;
  const hasDetail = Boolean(item.detail && item.detail.trim());
  const defaultThinkingOpen =
    item.kind === 'thinking' &&
    (thinkingDisplay === 'expanded' ||
      (thinkingDisplay === 'streaming' && item.status === 'running'));
  const open = userToggled !== null ? userToggled : defaultThinkingOpen;

  return (
    <div className="text-[12px]">
      <div
        onClick={() => hasDetail && setUserToggled(!open)}
        className={cn(
          'group flex h-6 items-center gap-2 rounded px-1.5 transition-colors',
          hasDetail && 'cursor-pointer hover:bg-[var(--secondary)]/80',
        )}
      >
        <span className="grid w-3.5 shrink-0 place-items-center">
          {item.status === 'running' ? (
            <Loader2 size={11} className="animate-spin text-[var(--muted-foreground)]" />
          ) : item.status === 'error' ? (
            <X size={11} className="text-[var(--destructive)]" />
          ) : (
            <Check size={11} className="text-[var(--muted-foreground)]/70" />
          )}
        </span>

        <Icon
          size={12}
          className={cn(
            'shrink-0',
            item.kind === 'edit' ? 'text-[var(--foreground)]' : 'text-[var(--muted-foreground)]',
          )}
        />

        <span
          className={cn(
            'min-w-0 flex-1 truncate font-mono text-[11.5px]',
            item.status === 'running'
              ? 'text-[var(--foreground)]'
              : item.status === 'error'
              ? 'text-[var(--destructive)]'
              : 'text-[var(--muted-foreground)] group-hover:text-[var(--foreground)]',
          )}
        >
          {item.title}
        </span>

        {item.filePath && onOpenFile && (
          <button
            type="button"
            title={t('openFile')}
            onClick={(e) => {
              e.stopPropagation();
              onOpenFile(item.filePath!);
            }}
            className="grid h-5 w-5 shrink-0 place-items-center rounded text-[var(--muted-foreground)] opacity-0 transition-opacity hover:bg-[var(--accent)] hover:text-[var(--foreground)] group-hover:opacity-100"
          >
            <ExternalLink size={10} />
          </button>
        )}

        {hasDetail && (
          <span className="shrink-0 text-[var(--muted-foreground)]/60">
            {open ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
          </span>
        )}
      </div>

      {open && hasDetail && (
        <pre
          className={cn(
            'my-1 ml-5 max-h-[260px] overflow-auto rounded-md border border-[var(--border)] bg-[var(--sidebar)] px-2.5 py-2 text-[11.5px] leading-relaxed whitespace-pre-wrap break-words text-[var(--muted-foreground)]',
            item.kind === 'thinking' ? 'font-sans italic' : 'font-mono text-[11px] break-all',
          )}
        >
          {item.detail}
        </pre>
      )}
    </div>
  );
}

export const ActivityLog = memo(function ActivityLog({
  activities,
  onOpenFile,
  defaultExpanded = false,
}: {
  activities?: ToolActivity[];
  onOpenFile?: (path: string) => void;
  defaultExpanded?: boolean;
}) {
  const { t } = useI18n();
  const { settings } = useSettings();
  const [expanded, setExpanded] = useState(defaultExpanded);

  if (!activities || activities.length === 0) return null;

  const running = activities.filter((a) => a.status === 'running');
  const finished = activities.filter((a) => a.status !== 'running');
  const foldLimit = settings.activityFoldThreshold;
  const canFold = foldLimit > 0 && finished.length > foldLimit;
  const foldFinished = !expanded && canFold;

  return (
    <div className="mb-2 border-l border-[var(--border)] pl-2">
      {foldFinished ? (
        <button
          type="button"
          onClick={() => setExpanded(true)}
          className="flex h-6 items-center gap-1.5 rounded px-1.5 text-[11.5px] text-[var(--muted-foreground)] transition-colors hover:bg-[var(--secondary)] hover:text-[var(--foreground)]"
        >
          <ChevronRight size={11} />
          <span>{t('stepsCompleted', { n: finished.length })}</span>
        </button>
      ) : (
        <>
          {canFold && !defaultExpanded && (
            <button
              type="button"
              onClick={() => setExpanded(false)}
              className="flex h-6 items-center gap-1.5 rounded px-1.5 text-[11.5px] text-[var(--muted-foreground)] transition-colors hover:bg-[var(--secondary)] hover:text-[var(--foreground)]"
            >
              <ChevronDown size={11} />
              <span>{t('stepsCompleted', { n: finished.length })}</span>
            </button>
          )}
          {finished.map((item) => (
            <ActivityRow
              key={item.id}
              item={item}
              thinkingDisplay={settings.thinkingDisplay}
              onOpenFile={onOpenFile}
            />
          ))}
        </>
      )}

      {running.map((item) => (
        <ActivityRow
          key={item.id}
          item={item}
          thinkingDisplay={settings.thinkingDisplay}
          onOpenFile={onOpenFile}
        />
      ))}
    </div>
  );
});
