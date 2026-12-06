import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Check, ChevronDown, Search, Star, X } from 'lucide-react';
import type { DetectedProvider, ProviderId } from '../../../shared/types';
import { useI18n } from '../i18n';
import { cn } from '../lib/cn';
import { Button } from './ui/button';
import { Popover, PopoverContent, PopoverTrigger } from './ui/popover';
import { formatEffort } from './NodeBits';
import { PROVIDER_META, PROVIDER_ORDER, ProviderIcon } from './ProviderIcon';

const FAV_KEY = 'nodemesh.favoriteModels';

function loadFavorites(): string[] {
  try {
    const raw = localStorage.getItem(FAV_KEY);
    if (!raw) return ['codex:gpt-6.2-sol', 'claude:claude-opus-5-5', 'claude:claude-sonnet-5-5'];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return ['codex:gpt-6.2-sol', 'claude:claude-opus-5-5'];
  }
}

interface PickerProps {
  providers: DetectedProvider[];
  selectedProvider: ProviderId | null;
  selectedModel: string;
  selectedEffort?: string;
  disabled?: boolean;
  /** 'edit' updates an existing member immediately; 'add' lets the user configure provider + model + effort before adding */
  mode?: 'edit' | 'add';
  /** Initial provider rail when opening in 'add' mode */
  defaultRail?: ProviderId;
  /** Optional custom trigger element (e.g. "+ Group Chat" button) */
  trigger?: ReactNode;
  /** Optional remove button inside council mode */
  onRemove?: () => void;
  /** Opens upward (inside bottom composer) or downward (inside centered empty hero) */
  placement?: 'up' | 'down';
  placeholder?: string;
  /** Optional controlled open state (e.g. auto-open on newly created canvas cards) */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  onChange: (next: { provider: ProviderId; model: string; effort?: string }) => void;
}

export function ModelPickerPopover({
  providers,
  selectedProvider,
  selectedModel,
  selectedEffort,
  disabled,
  mode = 'edit',
  defaultRail,
  trigger,
  onRemove,
  placement = 'up',
  placeholder,
  open: controlledOpen,
  onOpenChange,
  onChange,
}: PickerProps) {
  const { t } = useI18n();
  const isAddMode = mode === 'add';
  const [internalOpen, setInternalOpen] = useState(false);
  const open = controlledOpen !== undefined ? controlledOpen : internalOpen;
  const setOpen = (next: boolean) => {
    if (controlledOpen === undefined) setInternalOpen(next);
    onOpenChange?.(next);
  };
  const [rail, setRail] = useState<'fav' | ProviderId>(selectedProvider ?? defaultRail ?? 'codex');
  const [query, setQuery] = useState('');
  const [expanded, setExpanded] = useState(false);
  const [favorites, setFavorites] = useState<string[]>(loadFavorites);
  const [draft, setDraft] = useState<{ provider: ProviderId; model: string; effort?: string } | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  const effectiveProvider = isAddMode ? (draft?.provider ?? null) : selectedProvider;
  const effectiveModel = isAddMode ? (draft?.model ?? '') : selectedModel;
  const effectiveEffort = isAddMode ? draft?.effort : selectedEffort;

  const providerMap = useMemo(() => new Map(providers.map((p) => [p.id, p])), [providers]);

  const orderedProviders = useMemo(() => {
    const all = PROVIDER_ORDER.map(
      (id) =>
        providerMap.get(id) ?? {
          id,
          displayName: PROVIDER_META[id]?.name ?? id,
          command: PROVIDER_META[id]?.command ?? id,
          available: false,
          defaultModel: '',
          models: [],
          efforts: [],
          defaultEffort: '',
        },
    );
    return [...all.filter((p) => p.available), ...all.filter((p) => !p.available)];
  }, [providerMap]);

  useEffect(() => {
    if (open) {
      if (isAddMode) {
        setRail(defaultRail ?? orderedProviders.find((p) => p.available)?.id ?? 'codex');
        setDraft(null);
      } else if (selectedProvider) {
        setRail(selectedProvider);
      }
      setQuery('');
      setExpanded(false);
    }
  }, [open, selectedProvider, isAddMode, defaultRail, orderedProviders]);

  const toggleFav = (key: string) => {
    setFavorites((prev) => {
      const next = prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key];
      try {
        localStorage.setItem(FAV_KEY, JSON.stringify(next));
      } catch {
        /* ignore */
      }
      return next;
    });
  };

  const activeProviderObj = effectiveProvider ? providerMap.get(effectiveProvider) : null;
  const activeModelObj = activeProviderObj?.models.find(
    (m) => m.id === effectiveModel || (m.effortModelIds && Object.values(m.effortModelIds).includes(effectiveModel)),
  );
  const activeModelEfforts =
    activeModelObj?.efforts !== undefined ? activeModelObj.efforts : (activeProviderObj?.efforts ?? []);
  const triggerModelLabel = activeModelObj?.label ?? (effectiveModel || placeholder || t('selectModelFirst'));
  const triggerEffort =
    activeModelEfforts.length === 0
      ? undefined
      : effectiveEffort && activeModelEfforts.includes(effectiveEffort)
      ? effectiveEffort
      : activeModelObj?.defaultEffort ?? activeProviderObj?.defaultEffort;

  // Build visible model list for the middle column
  const visibleItems = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list: Array<{ provider: DetectedProvider; modelId: string; label: string; key: string }> = [];

    const sourceProviders =
      q.length > 0
        ? orderedProviders
        : rail === 'fav'
        ? orderedProviders
        : orderedProviders.filter((p) => p.id === rail);

    for (const p of sourceProviders) {
      for (const m of p.models) {
        const key = `${p.id}:${m.id}`;
        if (q.length === 0 && rail === 'fav' && !favorites.includes(key)) continue;
        if (
          q.length > 0 &&
          !m.label.toLowerCase().includes(q) &&
          !m.id.toLowerCase().includes(q) &&
          !p.displayName.toLowerCase().includes(q)
        ) {
          continue;
        }
        list.push({ provider: p, modelId: m.id, label: m.label, key });
      }
    }
    return list;
  }, [orderedProviders, rail, query, favorites]);

  const effortProvider =
    (isAddMode && draft?.provider ? providerMap.get(draft.provider) : null) ??
    (rail !== 'fav' ? providerMap.get(rail) : null) ??
    activeProviderObj ??
    orderedProviders.find((p) => p.available) ??
    orderedProviders[0];
  const effortTargetModel =
    (effortProvider?.id === effectiveProvider ? activeModelObj : null) ??
    effortProvider?.models[0] ??
    null;
  const effortChoices =
    effortTargetModel?.efforts !== undefined
      ? effortTargetModel.efforts
      : (effortProvider?.efforts ?? []);
  const currentEffort =
    effortChoices.length === 0
      ? undefined
      : effectiveEffort && effortChoices.includes(effectiveEffort)
      ? effectiveEffort
      : effortTargetModel?.defaultEffort ?? effortProvider?.defaultEffort ?? effortChoices[0];

  const computePick = (provider: DetectedProvider, modelId: string) => {
    const modelOpt = provider.models.find((m) => m.id === modelId);
    const allowedEfforts = modelOpt?.efforts !== undefined ? modelOpt.efforts : (provider.efforts ?? []);
    const nextEffort =
      allowedEfforts.length === 0
        ? undefined
        : effectiveEffort && allowedEfforts.includes(effectiveEffort)
        ? effectiveEffort
        : modelOpt?.defaultEffort ?? provider.defaultEffort ?? allowedEfforts[0];
    return { provider: provider.id, model: modelId, effort: nextEffort };
  };

  const pickModel = (provider: DetectedProvider, modelId: string, forceCommit = false) => {
    if (!provider.available) return;
    const next = computePick(provider, modelId);
    if (isAddMode && !forceCommit) {
      setDraft(next);
      return;
    }
    onChange(next);
    setOpen(false);
  };

  const pickEffort = (level: string) => {
    const targetProv = effortProvider?.id ?? effectiveProvider;
    if (!targetProv) return;
    const provObj = providerMap.get(targetProv);
    const targetModel =
      (targetProv === effectiveProvider ? activeModelObj?.id || effectiveModel : '') ||
      effortTargetModel?.id ||
      provObj?.defaultModel ||
      provObj?.models[0]?.id ||
      '';
    if (!targetModel) return;
    const next = { provider: targetProv, model: targetModel, effort: level };
    if (isAddMode) {
      setDraft(next);
      return;
    }
    onChange(next);
  };

  const confirmAdd = () => {
    if (!draft) return;
    onChange(draft);
    setDraft(null);
    setOpen(false);
  };

  const customProvider = rail !== 'fav' ? providerMap.get(rail) : activeProviderObj;
  const canUseCustom = Boolean(
    query.trim() && customProvider?.available && !visibleItems.some((i) => i.modelId === query.trim()),
  );

  return (
    <Popover open={open} onOpenChange={setOpen}>
      {trigger ? (
        <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      ) : (
        <div
          className={cn(
            'inline-flex h-7 max-w-full items-center rounded-md transition-colors',
            open
              ? 'bg-[var(--foreground)]/[0.09]'
              : 'bg-[var(--foreground)]/[0.045] hover:bg-[var(--foreground)]/[0.08]',
            disabled && 'opacity-45',
          )}
        >
          <PopoverTrigger asChild>
            <button
              type="button"
              disabled={disabled}
              className="inline-flex h-full min-w-0 items-center gap-1.5 px-2 text-[12px] font-medium text-[var(--foreground)] outline-none"
            >
              {selectedProvider && <ProviderIcon provider={selectedProvider} size={14} tile={false} />}
              <span className="max-w-[190px] truncate">{triggerModelLabel}</span>
              {selectedProvider && triggerEffort && (
                <span className="shrink-0 text-[11px] font-normal text-[var(--muted-foreground)]">
                  · {formatEffort(triggerEffort, t, true)}
                </span>
              )}
              <ChevronDown
                size={12}
                className={cn(
                  'shrink-0 text-[var(--muted-foreground)] transition-transform duration-150',
                  open && 'rotate-180',
                )}
              />
            </button>
          </PopoverTrigger>

          {onRemove && (
            <button
              type="button"
              data-remove-member="1"
              disabled={disabled}
              onClick={(e) => {
                e.stopPropagation();
                onRemove();
              }}
              title={t('removeModel')}
              className="mr-1 inline-grid h-5 w-5 shrink-0 place-items-center rounded text-[var(--muted-foreground)] transition-colors hover:bg-[var(--background)] hover:text-[var(--foreground)]"
            >
              <X size={11} />
            </button>
          )}
        </div>
      )}

      <PopoverContent
        side={placement === 'down' ? 'bottom' : 'top'}
        align="start"
        sideOffset={8}
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          searchRef.current?.focus();
        }}
        onEscapeKeyDown={(e) => e.stopPropagation()}
        className="w-[468px] max-w-[calc(100vw-2rem)] overflow-hidden p-0"
      >
        <div className="grid h-[324px] grid-cols-[44px_1fr_148px] overflow-hidden">
          {/* Column 1: Provider Icon Rail */}
          <div className="flex min-h-0 flex-col items-center gap-1 overflow-y-auto border-r border-[var(--border)] bg-[var(--sidebar)] py-2">
            <button
              type="button"
              onClick={() => setRail('fav')}
              title={t('favorites')}
              className={cn(
                'relative grid h-8 w-8 shrink-0 place-items-center rounded-lg transition-colors',
                rail === 'fav'
                  ? 'bg-[var(--accent)] text-[var(--foreground)]'
                  : 'text-[var(--muted-foreground)] hover:bg-[var(--secondary)] hover:text-[var(--foreground)]',
              )}
            >
              {rail === 'fav' && (
                <span className="absolute -left-1.5 h-4 w-0.5 rounded-full bg-[var(--foreground)]" />
              )}
              <Star size={15} fill={rail === 'fav' ? 'currentColor' : 'none'} />
            </button>

            <div className="my-1 h-px w-5 shrink-0 bg-[var(--border)]" />

            {orderedProviders.map((p, idx) => {
              const active = rail === p.id;
              const prev = idx > 0 ? orderedProviders[idx - 1] : null;
              const dividerBefore = Boolean(prev?.available && !p.available);
              return (
                <div key={p.id} className="flex shrink-0 flex-col items-center">
                  {dividerBefore && <div className="my-1 h-px w-5 bg-[var(--border)]" />}
                  <button
                    type="button"
                    onClick={() => setRail(p.id)}
                    title={`${p.displayName}${p.available ? '' : ` (${t('notInstalled')})`}`}
                    className={cn(
                      'relative grid h-8 w-8 shrink-0 place-items-center rounded-lg transition-colors',
                      active
                        ? 'bg-[var(--accent)] text-[var(--foreground)]'
                        : 'text-[var(--muted-foreground)] hover:bg-[var(--secondary)]',
                      !p.available && 'opacity-40',
                    )}
                  >
                    {active && (
                      <span className="absolute -left-1.5 h-4 w-0.5 rounded-full bg-[var(--foreground)]" />
                    )}
                    <ProviderIcon provider={p.id} size={17} tile={false} dim={!p.available} />
                  </button>
                </div>
              );
            })}
          </div>

          {/* Column 2: Searchable Model List */}
          <div className="flex min-h-0 min-w-0 flex-col overflow-hidden border-r border-[var(--border)]">
            <div className="flex h-10 shrink-0 items-center gap-2 border-b border-[var(--border)] px-3">
              <Search size={13} className="shrink-0 text-[var(--muted-foreground)]" />
              <input
                ref={searchRef}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={t('searchModels')}
                className="w-full min-w-0 bg-transparent text-[12.5px] text-[var(--foreground)] placeholder:text-[var(--muted-foreground)] outline-none"
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && canUseCustom && customProvider) {
                    pickModel(customProvider, query.trim(), true);
                  } else if (e.key === 'Enter' && isAddMode && draft) {
                    confirmAdd();
                  }
                }}
              />
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-1.5">
              {(query.trim() || expanded ? visibleItems : visibleItems.slice(0, 8)).map((item) => {
                const isSelected =
                  effectiveProvider === item.provider.id &&
                  (effectiveModel === item.modelId || activeModelObj?.id === item.modelId);
                const isFav = favorites.includes(item.key);
                return (
                  <div
                    key={item.key}
                    role="option"
                    aria-selected={isSelected}
                    onClick={() => {
                      if (!item.provider.available) return;
                      pickModel(item.provider, item.modelId, false);
                    }}
                    onDoubleClick={() => {
                      if (!item.provider.available || !isAddMode) return;
                      pickModel(item.provider, item.modelId, true);
                    }}
                    className={cn(
                      'group flex items-center gap-2 rounded-lg px-2 py-1.5 text-[12.5px] transition-colors',
                      item.provider.available ? 'cursor-pointer' : 'cursor-not-allowed opacity-45',
                      isSelected
                        ? 'bg-[var(--accent)] font-medium text-[var(--foreground)]'
                        : 'text-[var(--foreground)]/90 hover:bg-[var(--secondary)]',
                    )}
                  >
                    <ProviderIcon provider={item.provider.id} size={15} tile={false} dim={!item.provider.available} />
                    <span className="min-w-0 flex-1 truncate">{item.label}</span>
                    {isSelected && <Check size={13} className="shrink-0 text-[var(--foreground)]" />}
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        toggleFav(item.key);
                      }}
                      title={t('favorites')}
                      className={cn(
                        'grid h-5 w-5 shrink-0 place-items-center rounded transition-opacity',
                        isFav
                          ? 'text-amber-500 opacity-100'
                          : 'text-[var(--muted-foreground)] opacity-0 hover:text-[var(--foreground)] group-hover:opacity-100',
                      )}
                    >
                      <Star size={12} fill={isFav ? 'currentColor' : 'none'} />
                    </button>
                  </div>
                );
              })}

              {!query.trim() && !expanded && visibleItems.length > 8 && (
                <button
                  type="button"
                  onClick={() => setExpanded(true)}
                  className="mt-0.5 flex w-full items-center rounded-lg px-2 py-1.5 text-left text-[12px] text-[var(--muted-foreground)] transition-colors hover:bg-[var(--secondary)] hover:text-[var(--foreground)]"
                >
                  {t('showMore', { n: visibleItems.length - 8 })}
                </button>
              )}

              {canUseCustom && customProvider && (
                <button
                  type="button"
                  onClick={() => pickModel(customProvider, query.trim(), true)}
                  className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[12.5px] text-[var(--foreground)] transition-colors hover:bg-[var(--secondary)]"
                >
                  <ProviderIcon provider={customProvider.id} size={15} tile={false} />
                  <span className="truncate">{t('useCustomModel', { model: query.trim() })}</span>
                </button>
              )}

              {visibleItems.length === 0 && !canUseCustom && (
                <div className="px-3 py-8 text-center text-[12px] text-[var(--muted-foreground)]">
                  {t('noModelsFound')}
                </div>
              )}
            </div>
          </div>

          {/* Column 3: Reasoning / Thinking Level */}
          <div className="flex min-h-0 flex-col overflow-hidden bg-[var(--sidebar)]/50">
            <div className="flex h-10 shrink-0 items-center border-b border-[var(--border)] px-3">
              <span className="text-[11.5px] font-medium text-[var(--muted-foreground)]">
                {t('thinkingLevel')}
              </span>
            </div>
            <div className="min-h-0 flex-1 space-y-0.5 overflow-y-auto overscroll-contain p-1.5">
              {effortChoices.length === 0 ? (
                <div className="px-2 py-6 text-center text-[11.5px] leading-relaxed text-[var(--muted-foreground)]">
                  {t('effortFixed')}
                </div>
              ) : (
                effortChoices.map((level) => {
                  const active = currentEffort === level;
                  return (
                    <button
                      key={level}
                      type="button"
                      onClick={() => pickEffort(level)}
                      className={cn(
                        'flex w-full items-center justify-between rounded-lg px-2.5 py-1.5 text-left text-[12.5px] transition-colors',
                        active
                          ? 'bg-[var(--accent)] font-medium text-[var(--foreground)]'
                          : 'text-[var(--muted-foreground)] hover:bg-[var(--secondary)] hover:text-[var(--foreground)]',
                      )}
                    >
                      <span className="truncate">{formatEffort(level, t)}</span>
                      {active && <Check size={13} className="shrink-0 text-[var(--foreground)]" />}
                    </button>
                  );
                })
              )}
            </div>
          </div>
        </div>

        {/* Add-to-Group-Chat Confirmation Footer */}
        {isAddMode && (
          <div className="flex items-center justify-between gap-2 border-t border-[var(--border)] bg-[var(--sidebar)] px-3 py-2">
            <div className="flex min-w-0 items-center gap-1.5 text-[11.5px] text-[var(--muted-foreground)]">
              {draft ? (
                <>
                  <ProviderIcon provider={draft.provider} size={13} tile={false} />
                  <span className="truncate font-medium text-[var(--foreground)]">{triggerModelLabel}</span>
                  {draft.effort && (
                    <span className="shrink-0 text-[11px] text-[var(--muted-foreground)]">
                      · {formatEffort(draft.effort, t, true)}
                    </span>
                  )}
                </>
              ) : (
                <span className="truncate">{t('pickModelToAddHint')}</span>
              )}
            </div>
            <Button variant="primary" size="xs" disabled={!draft} onClick={confirmAdd}>
              {t('addToGroupChat')}
            </Button>
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}

export { PROVIDER_ORDER };
