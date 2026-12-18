import React, { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import { Search, MapPin, X, Loader2, Building2, Map as MapIcon } from 'lucide-react';
import { GisLayer } from '../types/gis';
import {
  searchLocalMunicipalities,
  searchLocalMunicipalitiesSync,
  searchLocalProjects,
  searchRemoteAddresses,
  UnifiedSearchResult,
} from '../utils/addressSearch';

interface AddressSearchProps {
  layers: GisLayer[];
  onFlyTo: (
    lat: number,
    lon: number,
    bbox?: [number, number, number, number],
    zoomHint?: number
  ) => void;
}

const DEBOUNCE_MS = 270;

export const AddressSearch: React.FC<AddressSearchProps> = ({ layers, onFlyTo }) => {
  const [isExpanded, setIsExpanded] = useState(false);
  const [query, setQuery] = useState('');
  const [projectResults, setProjectResults] = useState<UnifiedSearchResult[]>([]);
  const [municipalityResults, setMunicipalityResults] = useState<UnifiedSearchResult[]>([]);
  const [addressResults, setAddressResults] = useState<UnifiedSearchResult[]>([]);
  const [isSearchingRemote, setIsSearchingRemote] = useState(false);
  const [hasSearchedRemote, setHasSearchedRemote] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);

  const containerRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const itemRefs = useRef<Map<number, HTMLButtonElement>>(new Map());
  const abortControllerRef = useRef<AbortController | null>(null);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const munRequestSeqRef = useRef(0);

  const cancelPendingRequests = useCallback(() => {
    if (debounceTimerRef.current) {
      clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
  }, []);

  const closeAndReset = useCallback(() => {
    cancelPendingRequests();
    setIsExpanded(false);
    setQuery('');
    setProjectResults([]);
    setMunicipalityResults([]);
    setAddressResults([]);
    setIsSearchingRemote(false);
    setHasSearchedRemote(false);
    setActiveIndex(-1);
  }, [cancelPendingRequests]);

  // Auto-focus when opening the floating search box
  useEffect(() => {
    if (isExpanded) {
      const raf = requestAnimationFrame(() => {
        inputRef.current?.focus();
      });
      return () => cancelAnimationFrame(raf);
    }
  }, [isExpanded]);

  // Close on outside click or global Escape
  useEffect(() => {
    if (!isExpanded) return;

    const handleClickOutside = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        closeAndReset();
      }
    };
    const handleGlobalKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        closeAndReset();
      }
    };

    document.addEventListener('mousedown', handleClickOutside);
    window.addEventListener('keydown', handleGlobalKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      window.removeEventListener('keydown', handleGlobalKeyDown);
    };
  }, [isExpanded, closeAndReset]);

  // Cleanup timers/requests on unmount
  useEffect(() => {
    return () => cancelPendingRequests();
  }, [cancelPendingRequests]);

  // Two-phase hybrid search: instant local + debounced remote with AbortController
  useEffect(() => {
    if (!isExpanded) return;

    const trimmed = query.trim();
    cancelPendingRequests();
    setActiveIndex(-1);

    if (trimmed.length < 2) {
      setProjectResults([]);
      setMunicipalityResults([]);
      setAddressResults([]);
      setIsSearchingRemote(false);
      setHasSearchedRemote(false);
      return;
    }

    // Phase 1 (0ms): Local projects + SP municipalities
    const localProjects = searchLocalProjects(trimmed, layers, 5);
    setProjectResults(localProjects);

    const syncMuns = searchLocalMunicipalitiesSync(trimmed, 4);
    if (syncMuns !== null) {
      setMunicipalityResults(syncMuns);
    } else {
      const seq = ++munRequestSeqRef.current;
      searchLocalMunicipalities(trimmed, 4).then((asyncMuns) => {
        if (munRequestSeqRef.current === seq) {
          setMunicipalityResults(asyncMuns);
        }
      });
    }

    // Phase 2 (debounced ~270ms): ViaCEP + Photon + Nominatim fallback
    if (trimmed.length < 3) {
      setAddressResults([]);
      setIsSearchingRemote(false);
      setHasSearchedRemote(false);
      return;
    }

    setIsSearchingRemote(true);
    setHasSearchedRemote(false);

    debounceTimerRef.current = setTimeout(async () => {
      const controller = new AbortController();
      abortControllerRef.current = controller;

      try {
        const remote = await searchRemoteAddresses(trimmed, controller.signal);
        if (!controller.signal.aborted) {
          setAddressResults(remote);
          setIsSearchingRemote(false);
          setHasSearchedRemote(true);
        }
      } catch (err: any) {
        if (err?.name !== 'AbortError' && !controller.signal.aborted) {
          setAddressResults([]);
          setIsSearchingRemote(false);
          setHasSearchedRemote(true);
        }
      }
    }, DEBOUNCE_MS);
  }, [query, layers, isExpanded, cancelPendingRequests]);

  // Grouped structure & flattened index for seamless keyboard navigation
  const groupedSections = useMemo(() => {
    const sections: Array<{
      key: 'empreendimento' | 'municipio' | 'endereco';
      label: string;
      items: UnifiedSearchResult[];
    }> = [];

    if (projectResults.length > 0) {
      sections.push({
        key: 'empreendimento',
        label: 'Empreendimentos do Mapa',
        items: projectResults,
      });
    }
    if (municipalityResults.length > 0) {
      sections.push({
        key: 'municipio',
        label: 'Municípios (SP)',
        items: municipalityResults,
      });
    }
    if (addressResults.length > 0) {
      sections.push({
        key: 'endereco',
        label: 'Endereços e Locais',
        items: addressResults,
      });
    }

    return sections;
  }, [projectResults, municipalityResults, addressResults]);

  const flatResults = useMemo(
    () => groupedSections.flatMap((section) => section.items),
    [groupedSections]
  );

  // Scroll active keyboard selection into view smoothly
  useEffect(() => {
    if (activeIndex >= 0) {
      const el = itemRefs.current.get(activeIndex);
      el?.scrollIntoView({ block: 'nearest' });
    }
  }, [activeIndex]);

  const handleSelectResult = useCallback(
    (item: UnifiedSearchResult) => {
      onFlyTo(item.lat, item.lon, item.bbox, item.zoomHint);
      closeAndReset();
    },
    [onFlyTo, closeAndReset]
  );

  const handleImmediateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (flatResults.length > 0) {
      const target = activeIndex >= 0 && activeIndex < flatResults.length
        ? flatResults[activeIndex]
        : flatResults[0];
      handleSelectResult(target);
      return;
    }

    const trimmed = query.trim();
    if (trimmed.length < 2) return;

    // Trigger immediate remote search if Enter is pressed before debounce completes
    cancelPendingRequests();
    const controller = new AbortController();
    abortControllerRef.current = controller;
    setIsSearchingRemote(true);

    try {
      const [muns, remote] = await Promise.all([
        searchLocalMunicipalities(trimmed, 4),
        searchRemoteAddresses(trimmed, controller.signal),
      ]);
      if (controller.signal.aborted) return;

      setMunicipalityResults(muns);
      setAddressResults(remote);
      setIsSearchingRemote(false);
      setHasSearchedRemote(true);

      const combined = [...projectResults, ...muns, ...remote];
      if (combined.length > 0) {
        handleSelectResult(combined[0]);
      }
    } catch (err: any) {
      if (err?.name !== 'AbortError' && !controller.signal.aborted) {
        setIsSearchingRemote(false);
        setHasSearchedRemote(true);
      }
    }
  };

  const handleInputKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') {
      if (flatResults.length === 0) return;
      e.preventDefault();
      setActiveIndex((prev) => (prev + 1) % flatResults.length);
    } else if (e.key === 'ArrowUp') {
      if (flatResults.length === 0) return;
      e.preventDefault();
      setActiveIndex((prev) => (prev <= 0 ? flatResults.length - 1 : prev - 1));
    } else if (e.key === 'Escape') {
      e.preventDefault();
      closeAndReset();
    }
  };

  const showDropdown =
    isExpanded &&
    query.trim().length >= 2 &&
    (flatResults.length > 0 || isSearchingRemote || hasSearchedRemote);

  const showEmptyState =
    !isSearchingRemote &&
    hasSearchedRemote &&
    flatResults.length === 0 &&
    query.trim().length >= 2;

  let runningIndex = 0;

  return (
    <div ref={containerRef} className="relative">
      <button
        type="button"
        onClick={() => {
          if (isExpanded) {
            closeAndReset();
          } else {
            setIsExpanded(true);
          }
        }}
        className={`flex flex-col items-center justify-center w-11 h-11 rounded-lg transition-colors cursor-pointer ${
          isExpanded
            ? 'bg-red-50 text-red-600'
            : 'text-slate-700 hover:text-red-600 hover:bg-slate-100'
        }`}
        title="Buscar endereço, CEP, município ou empreendimento"
        aria-expanded={isExpanded}
        aria-label="Buscar endereço, CEP, município ou empreendimento"
      >
        <Search className="w-4 h-4 mb-0.5" />
        <span className="text-[8px] font-bold tracking-widest leading-none">BUSCA</span>
      </button>

      {isExpanded && (
        <div
          className="absolute top-0 left-[110%] ml-2 w-72 sm:w-96 z-[1001]"
          role="combobox"
          aria-expanded={showDropdown}
          aria-haspopup="listbox"
        >
          <form onSubmit={handleImmediateSubmit} className="relative flex items-center h-11 shadow-xl rounded-xl">
            <div className="absolute left-3.5 text-slate-400 pointer-events-none">
              <Search className="w-4 h-4" />
            </div>

            <input
              ref={inputRef}
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={handleInputKeyDown}
              placeholder="Endereço, CEP, município ou protocolo..."
              autoComplete="off"
              spellCheck={false}
              className="w-full h-full bg-white/95 border border-slate-200/90 rounded-xl py-2 pl-10 pr-16 text-[13px] font-medium text-slate-800 placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-red-600/25 focus:border-red-500 backdrop-blur-md transition-all"
              aria-autocomplete="list"
              aria-controls="map-address-search-listbox"
            />

            <div className="absolute right-2 flex items-center gap-1">
              {isSearchingRemote && (
                <div className="p-1 text-red-600" aria-label="Buscando endereços">
                  <Loader2 className="w-4 h-4 animate-spin" />
                </div>
              )}
              {query && (
                <button
                  type="button"
                  onClick={() => {
                    cancelPendingRequests();
                    setQuery('');
                    setProjectResults([]);
                    setMunicipalityResults([]);
                    setAddressResults([]);
                    setIsSearchingRemote(false);
                    setHasSearchedRemote(false);
                    setActiveIndex(-1);
                    inputRef.current?.focus();
                  }}
                  className="p-1.5 text-slate-400 hover:text-slate-700 hover:bg-slate-100 rounded-lg transition-colors cursor-pointer"
                  title="Limpar busca"
                  aria-label="Limpar busca"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          </form>

          {showDropdown && (
            <div
              id="map-address-search-listbox"
              role="listbox"
              className="mt-2 w-full bg-white/95 border border-slate-200/90 rounded-xl shadow-2xl backdrop-blur-md overflow-hidden flex flex-col"
            >
              {flatResults.length > 0 && (
                <div className="max-h-80 overflow-y-auto divide-y divide-slate-100">
                  {groupedSections.map((section) => (
                    <div key={section.key} className="py-1.5">
                      <div className="px-3.5 pt-1 pb-1.5 flex items-center justify-between">
                        <span className="text-[11px] font-semibold text-slate-500 tracking-tight">
                          {section.label}
                        </span>
                      </div>

                      <div className="px-1.5 space-y-0.5">
                        {section.items.map((item) => {
                          const currentIndex = runningIndex++;
                          const isActive = currentIndex === activeIndex;

                          return (
                            <button
                              key={item.id}
                              ref={(el) => {
                                if (el) itemRefs.current.set(currentIndex, el);
                                else itemRefs.current.delete(currentIndex);
                              }}
                              type="button"
                              role="option"
                              aria-selected={isActive}
                              onMouseEnter={() => setActiveIndex(currentIndex)}
                              onClick={() => handleSelectResult(item)}
                              className={`w-full text-left px-2.5 py-2 rounded-lg flex items-start gap-2.5 transition-colors cursor-pointer ${
                                isActive
                                  ? 'bg-red-50/85 text-slate-900'
                                  : 'hover:bg-slate-100/80 text-slate-800'
                              }`}
                            >
                              <div className="mt-0.5 shrink-0">
                                {item.category === 'empreendimento' ? (
                                  <Building2
                                    className={`w-4 h-4 ${
                                      isActive ? 'text-red-600' : 'text-red-500/85'
                                    }`}
                                  />
                                ) : item.category === 'municipio' ? (
                                  <MapIcon
                                    className={`w-4 h-4 ${
                                      isActive ? 'text-sky-600' : 'text-sky-500/85'
                                    }`}
                                  />
                                ) : (
                                  <MapPin
                                    className={`w-4 h-4 ${
                                      item.isCep
                                        ? 'text-emerald-600'
                                        : isActive
                                          ? 'text-red-600'
                                          : 'text-slate-400'
                                    }`}
                                  />
                                )}
                              </div>

                              <div className="min-w-0 flex-1">
                                <div className="text-[13px] font-semibold text-slate-900 leading-snug truncate tabular-nums">
                                  {item.title}
                                </div>
                                {item.subtitle && (
                                  <div className="text-[11px] text-slate-500 leading-snug truncate mt-0.5 tabular-nums">
                                    {item.subtitle}
                                  </div>
                                )}
                              </div>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  ))}
                </div>
              )}

              {isSearchingRemote && flatResults.length === 0 && (
                <div className="px-4 py-4 flex items-center gap-2.5 text-xs text-slate-500">
                  <Loader2 className="w-3.5 h-3.5 animate-spin text-red-600 shrink-0" />
                  <span>Buscando endereços e locais...</span>
                </div>
              )}

              {showEmptyState && (
                <div className="px-4 py-4 text-left">
                  <p className="text-[13px] font-semibold text-slate-700">
                    Nenhum resultado encontrado
                  </p>
                  <p className="text-[11px] text-slate-500 mt-1 leading-relaxed">
                    Tente informar rua e cidade (ex.: Av. Paulista, São Paulo), o número do protocolo ou um CEP (ex.: 01310-100).
                  </p>
                </div>
              )}

              {flatResults.length > 0 && (
                <div className="px-3.5 py-1.5 bg-slate-50/80 border-t border-slate-100 flex items-center justify-between text-[10px] text-slate-400">
                  <span>↑↓ navegar · Enter selecionar · Esc fechar</span>
                  {isSearchingRemote && (
                    <span className="text-slate-500">Atualizando endereços…</span>
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
