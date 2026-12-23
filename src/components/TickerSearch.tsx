import { useState, useRef, useEffect } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, type TickerSearchResult } from '@/lib/api';

interface TickerSearchProps {
    onSelect: (result: Pick<TickerSearchResult, 'symbol' | 'name'>) => void;
    placeholder?: string;
    /** 검색어가 비어 있을 때 보여줄 최근 본 종목. */
    recent?: string[];
}

export function TickerSearch({
    onSelect,
    placeholder = '종목 검색 (심볼 또는 회사명)',
    recent = [],
}: TickerSearchProps) {
    const [query, setQuery] = useState('');
    const [isOpen, setIsOpen] = useState(false);
    const inputRef = useRef<HTMLInputElement>(null);
    const containerRef = useRef<HTMLDivElement>(null);

    const {
        data: results = [],
        isFetching,
        isError,
    } = useQuery({
        queryKey: ['ticker-search', query],
        queryFn: ({ queryKey: [, q], signal }) => api.searchTickers(q as string, signal),
        enabled: query.length >= 1,
        staleTime: 30_000,
    });

    useEffect(() => {
        function handleClickOutside(e: PointerEvent) {
            if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
                setIsOpen(false);
            }
        }
        document.addEventListener('pointerdown', handleClickOutside);
        return () => document.removeEventListener('pointerdown', handleClickOutside);
    }, []);

    const showRecent = isOpen && query.length === 0 && recent.length > 0;

    function handleSelect(result: Pick<TickerSearchResult, 'symbol' | 'name'>) {
        onSelect(result);
        setQuery('');
        setIsOpen(false);
    }

    return (
        <div ref={containerRef} className="relative">
            <input
                ref={inputRef}
                type="search"
                inputMode="search"
                autoCapitalize="characters"
                autoCorrect="off"
                autoComplete="off"
                spellCheck={false}
                enterKeyHint="search"
                value={query}
                onChange={(e) => {
                    setQuery(e.target.value);
                    setIsOpen(true);
                }}
                onFocus={() => setIsOpen(true)}
                placeholder={placeholder}
                className="w-full rounded-lg border border-[#262626] bg-[#0a0a0a] px-3 py-2 text-sm outline-none focus:border-neutral-500"
                aria-label="종목 검색"
                aria-expanded={showRecent || (isOpen && results.length > 0)}
                role="combobox"
                aria-autocomplete="list"
            />
            {showRecent && (
                <div className="absolute z-20 mt-1 w-full rounded-lg border border-[#262626] bg-[#141414] p-2 shadow-lg">
                    <p className="px-1 text-[11px] text-neutral-500">최근 본 종목</p>
                    <ul
                        role="listbox"
                        aria-label="최근 본 종목"
                        className="mt-1 flex flex-wrap gap-1"
                    >
                        {recent.map((symbol) => (
                            <li key={symbol}>
                                <button
                                    type="button"
                                    role="option"
                                    aria-selected={false}
                                    onClick={() => handleSelect({ symbol, name: symbol })}
                                    className="min-h-11 rounded bg-[#1f1f1f] px-3 text-sm"
                                >
                                    {symbol}
                                </button>
                            </li>
                        ))}
                    </ul>
                </div>
            )}
            {isOpen && results.length > 0 && (
                <ul
                    role="listbox"
                    className="absolute z-20 mt-1 max-h-60 w-full overflow-y-auto rounded-lg border border-[#262626] bg-[#141414] shadow-lg"
                >
                    {results.map((result) => (
                        <li key={result.symbol}>
                            <button
                                type="button"
                                onClick={() => handleSelect(result)}
                                className="flex w-full items-center justify-between px-3 py-2.5 text-left transition-colors hover:bg-[#262626] active:bg-[#262626]"
                                role="option"
                            >
                                <div>
                                    <span className="text-sm font-medium">{result.symbol}</span>
                                    <span className="ml-2 text-xs text-neutral-400">
                                        {result.name}
                                    </span>
                                </div>
                                <span className="text-[10px] text-neutral-500">
                                    {result.exchange}
                                </span>
                            </button>
                        </li>
                    ))}
                </ul>
            )}
            {isOpen && query.length >= 1 && results.length === 0 && (
                <div className="absolute z-20 mt-1 w-full rounded-lg border border-[#262626] bg-[#141414] px-3 py-2.5 text-xs text-neutral-500">
                    {isFetching
                        ? '찾는 중…'
                        : isError
                          ? '검색하지 못했습니다. 다시 시도하세요.'
                          : '검색 결과가 없습니다. 영문 종목 코드나 회사 이름으로 찾아 보세요.'}
                </div>
            )}
        </div>
    );
}
