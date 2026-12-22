/** 테스트용 저장소. Node의 실험적 `localStorage`가 jsdom 것을 가려 버전마다 동작이 다르다. */
export function memoryStorage(): Storage {
    const saved = new Map<string, string>();
    return {
        getItem: (key) => saved.get(key) ?? null,
        setItem: (key, value) => void saved.set(key, value),
        removeItem: (key) => void saved.delete(key),
        clear: () => saved.clear(),
        key: (index) => [...saved.keys()][index] ?? null,
        get length() {
            return saved.size;
        },
    };
}
