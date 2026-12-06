import { useCallback, useEffect, useState } from 'react';
import {
  ArrowUp,
  Check,
  Clock,
  Folder,
  FolderOpen,
  HardDrive,
  Home,
  Loader2,
  X,
} from 'lucide-react';
import type { FsBrowseResponse } from '../../../shared/types';
import { api } from '../api';
import { useI18n } from '../i18n';
import { cn } from '../lib/cn';
import { useSettings } from '../settings';
import { useToast } from './Toast';

interface Props {
  open: boolean;
  mode: 'create' | 'switch' | 'default';
  initialPath?: string;
  initialName?: string;
  onClose: () => void;
  onConfirm: (result: { workspaceDir: string; name?: string }) => Promise<void> | void;
}

export function WorkspacePickerModal({
  open,
  mode,
  initialPath,
  initialName,
  onClose,
  onConfirm,
}: Props) {
  const { t } = useI18n();
  const { settings } = useSettings();
  const toast = useToast();

  const [canvasName, setCanvasName] = useState(initialName ?? '');
  const [nameEditedManually, setNameEditedManually] = useState(false);
  const [selectedPath, setSelectedPath] = useState(initialPath || settings.defaultWorkspaceDir || '');
  const [browse, setBrowse] = useState<FsBrowseResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [nativePicking, setNativePicking] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  const folderBasename = (dirPath: string) =>
    dirPath.replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean).pop() || '';

  const loadDir = useCallback(async (targetPath?: string) => {
    setLoading(true);
    try {
      const data = await api.fsList(targetPath);
      setBrowse(data);
      setSelectedPath(data.path);
    } catch {
      /* keep previous listing */
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    setNameEditedManually(false);
    const startPath = initialPath || settings.defaultWorkspaceDir || undefined;
    if (mode === 'create' && settings.autoNameCanvasFromDir && startPath) {
      setCanvasName(folderBasename(startPath) || initialName || '');
    } else {
      setCanvasName(initialName ?? '');
    }
    void loadDir(startPath);
  }, [open, mode, initialPath, initialName, settings.defaultWorkspaceDir, settings.autoNameCanvasFromDir, loadDir]);

  useEffect(() => {
    if (open && mode === 'create' && settings.autoNameCanvasFromDir && !nameEditedManually && selectedPath) {
      const base = folderBasename(selectedPath);
      if (base) setCanvasName(base);
    }
  }, [open, mode, settings.autoNameCanvasFromDir, nameEditedManually, selectedPath]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  const openNativeDialog = async () => {
    setNativePicking(true);
    try {
      const r = await api.fsPickNative(selectedPath || undefined);
      if (r.path) {
        await loadDir(r.path);
      }
    } catch (err) {
      toast.push('error', t('requestFailed'), err instanceof Error ? err.message : undefined);
    } finally {
      setNativePicking(false);
    }
  };

  const handleConfirm = async () => {
    const dir = selectedPath.trim();
    if (!dir || submitting) return;
    setSubmitting(true);
    try {
      await onConfirm({
        workspaceDir: dir,
        ...(mode === 'create' ? { name: canvasName.trim() || undefined } : {}),
      });
      onClose();
    } finally {
      setSubmitting(false);
    }
  };

  const title =
    mode === 'create'
      ? t('pickerNewCanvasTitle')
      : mode === 'default'
      ? t('settingsDefaultWorkspace')
      : t('pickerSwitchWorkspaceTitle');

  const recentList = settings.recentWorkspaces.filter(Boolean);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 backdrop-blur-[2px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="flex max-h-[82vh] w-full max-w-[660px] flex-col overflow-hidden rounded-2xl bg-[var(--popover)] text-[var(--foreground)] shadow-[var(--shadow-float)]">
        {/* Header */}
        <div className="flex h-11 shrink-0 items-center justify-between border-b border-[var(--border)] px-4">
          <div className="flex items-center gap-2">
            <FolderOpen size={15} className="text-[var(--muted-foreground)]" />
            <span className="text-[13.5px] font-semibold tracking-tight">{title}</span>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="grid h-6 w-6 place-items-center rounded-md text-[var(--muted-foreground)] transition-colors hover:bg-[var(--secondary)] hover:text-[var(--foreground)]"
          >
            <X size={14} />
          </button>
        </div>

        {/* Body */}
        <div className="flex min-h-0 flex-1 flex-col gap-3.5 overflow-hidden p-4">
          {/* Optional Canvas Name (only when creating a new canvas) */}
          {mode === 'create' && (
            <div className="space-y-1.5">
              <label className="block text-[11.5px] font-medium text-[var(--muted-foreground)]">
                {t('pickerCanvasName')}
              </label>
              <input
                value={canvasName}
                onChange={(e) => {
                  setNameEditedManually(true);
                  setCanvasName(e.target.value);
                }}
                placeholder={t('untitledCanvas')}
                className="h-8 w-full rounded-md border border-[var(--border-strong)] bg-[var(--background)] px-2.5 text-[12.5px] text-[var(--foreground)] placeholder:text-[var(--muted-foreground)] outline-none focus:border-[var(--foreground)]/45"
              />
            </div>
          )}

          {/* Selected Path Bar + Native Windows Folder Picker Button */}
          <div className="space-y-1.5">
            <label className="block text-[11.5px] font-medium text-[var(--muted-foreground)]">
              {t('pickerSelectedPath')}
            </label>
            <div className="flex items-center gap-2">
              <input
                value={selectedPath}
                onChange={(e) => setSelectedPath(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void loadDir(selectedPath);
                  }
                }}
                spellCheck={false}
                placeholder={t('workspacePlaceholder')}
                className="h-8 min-w-0 flex-1 rounded-md border border-[var(--border-strong)] bg-[var(--background)] px-2.5 font-mono text-[12px] text-[var(--foreground)] placeholder:text-[var(--muted-foreground)] outline-none focus:border-[var(--foreground)]/45"
              />
              <button
                type="button"
                disabled={nativePicking}
                onClick={() => void openNativeDialog()}
                className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md border border-[var(--border-strong)] bg-[var(--secondary)] px-3 text-[12px] font-medium text-[var(--foreground)] transition-colors hover:bg-[var(--accent)] disabled:opacity-50"
              >
                {nativePicking ? <Loader2 size={13} className="animate-spin" /> : <FolderOpen size={13} />}
                <span>{t('nativeFolderPicker')}</span>
              </button>
            </div>
          </div>

          {/* Recent Workspaces */}
          {recentList.length > 0 && (
            <div className="space-y-1.5">
              <div className="flex items-center gap-1.5 text-[11px] font-medium text-[var(--muted-foreground)]">
                <Clock size={11} />
                <span>{t('pickerRecent')}</span>
              </div>
              <div className="flex flex-wrap gap-1.5">
                {recentList.slice(0, 6).map((dir) => {
                  const active = dir.toLowerCase() === selectedPath.toLowerCase();
                  return (
                    <button
                      key={dir}
                      type="button"
                      onClick={() => void loadDir(dir)}
                      title={dir}
                      className={cn(
                        'inline-flex max-w-full items-center gap-1.5 rounded-md border px-2 py-1 font-mono text-[11px] transition-colors',
                        active
                          ? 'border-[var(--foreground)]/40 bg-[var(--accent)] text-[var(--foreground)]'
                          : 'border-[var(--border)] bg-[var(--background)] text-[var(--muted-foreground)] hover:border-[var(--border-strong)] hover:text-[var(--foreground)]',
                      )}
                    >
                      <Folder size={11} className="shrink-0" />
                      <span className="max-w-[260px] truncate">{dir}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* Local Directory Browser */}
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-lg border border-[var(--border)] bg-[var(--background)]">
            {/* Browser Toolbar: Drives + Home + Up */}
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-1.5 border-b border-[var(--border)] bg-[var(--sidebar)] px-2.5 py-1.5">
              <div className="flex flex-wrap items-center gap-1">
                {browse?.drives.map((drive) => (
                  <button
                    key={drive}
                    type="button"
                    onClick={() => void loadDir(drive)}
                    className={cn(
                      'inline-flex h-6 items-center gap-1 rounded px-1.5 font-mono text-[11px] transition-colors',
                      browse.path.toUpperCase().startsWith(drive.toUpperCase())
                        ? 'bg-[var(--accent)] font-medium text-[var(--foreground)]'
                        : 'text-[var(--muted-foreground)] hover:bg-[var(--secondary)] hover:text-[var(--foreground)]',
                    )}
                  >
                    <HardDrive size={11} />
                    <span>{drive}</span>
                  </button>
                ))}
              </div>

              <div className="flex items-center gap-1">
                {browse?.homeDir && (
                  <button
                    type="button"
                    onClick={() => void loadDir(browse.homeDir)}
                    className="inline-flex h-6 items-center gap-1 rounded px-2 text-[11px] text-[var(--muted-foreground)] transition-colors hover:bg-[var(--secondary)] hover:text-[var(--foreground)]"
                  >
                    <Home size={11} />
                    <span>{t('pickerHome')}</span>
                  </button>
                )}
                <button
                  type="button"
                  disabled={!browse?.parent || loading}
                  onClick={() => browse?.parent && void loadDir(browse.parent)}
                  className="inline-flex h-6 items-center gap-1 rounded px-2 text-[11px] text-[var(--muted-foreground)] transition-colors hover:bg-[var(--secondary)] hover:text-[var(--foreground)] disabled:opacity-35"
                >
                  <ArrowUp size={11} />
                  <span>{t('pickerUpLevel')}</span>
                </button>
              </div>
            </div>

            {/* Directory Entries */}
            <div className="min-h-[180px] flex-1 overflow-y-auto p-1.5">
              {loading && !browse ? (
                <div className="grid h-full place-items-center text-[12px] text-[var(--muted-foreground)]">
                  {t('loading')}
                </div>
              ) : !browse || browse.entries.length === 0 ? (
                <div className="grid h-full place-items-center py-8 text-[12px] text-[var(--muted-foreground)]">
                  {t('pickerEmptyDir')}
                </div>
              ) : (
                <div className="grid grid-cols-1 gap-0.5 sm:grid-cols-2">
                  {browse.entries.map((entry) => (
                    <button
                      key={entry.path}
                      type="button"
                      onClick={() => void loadDir(entry.path)}
                      title={entry.path}
                      className="flex h-7 items-center gap-2 rounded-md px-2 text-left text-[12px] text-[var(--foreground)] transition-colors hover:bg-[var(--secondary)]"
                    >
                      <Folder size={13} className="shrink-0 text-[var(--muted-foreground)]" />
                      <span className="min-w-0 flex-1 truncate">{entry.name}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>

        {/* Footer */}
        <div className="flex shrink-0 items-center justify-between border-t border-[var(--border)] bg-[var(--sidebar)] px-4 py-2.5">
          <span className="min-w-0 truncate pr-3 font-mono text-[11px] text-[var(--muted-foreground)]">
            {selectedPath}
          </span>
          <div className="flex shrink-0 items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="h-8 rounded-md border border-[var(--border-strong)] bg-[var(--card)] px-3 text-[12px] font-medium text-[var(--foreground)] transition-colors hover:bg-[var(--secondary)]"
            >
              {t('backToList')}
            </button>
            <button
              type="button"
              disabled={!selectedPath.trim() || submitting}
              onClick={() => void handleConfirm()}
              className="inline-flex h-8 items-center gap-1.5 rounded-md bg-[var(--primary)] px-3.5 text-[12px] font-medium text-[var(--primary-foreground)] transition-opacity hover:opacity-90 disabled:opacity-45"
            >
              {submitting ? <Loader2 size={12} className="animate-spin" /> : <Check size={13} />}
              <span>{mode === 'create' ? t('pickerCreateBtn') : t('pickerApplyBtn')}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
