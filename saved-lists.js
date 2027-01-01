globalThis.SavedStopLists = {
    create(storage) {
        const key = 'translink_saved_stop_lists';
        const maxNameLen = globalThis.TRANSIT_CONFIG?.frontend?.ui?.maxSavedListNameLength ?? 30;
        const validStop = stop => Boolean(
            stop
            && typeof stop.stop_id === 'string'
            && stop.stop_id
            && typeof stop.stop_name === 'string'
            && Number.isFinite(Number(stop.lat))
            && Number.isFinite(Number(stop.lon))
        );

        function all() {
            try {
                if (!storage) return [];
                const parsed = JSON.parse(storage.getItem(key) || '[]');
                if (!Array.isArray(parsed)) return [];
                return parsed.filter(item =>
                    item
                    && typeof item.name === 'string'
                    && item.name.trim()
                    && item.name.length <= maxNameLen
                    && Array.isArray(item.stops)
                    && item.stops.length > 0
                    && item.stops.every(validStop)
                );
            } catch (_) {
                return [];
            }
        }

        function write(lists) {
            try {
                if (!storage) return false;
                storage.setItem(key, JSON.stringify(lists));
                return true;
            } catch (_) {
                return false;
            }
        }

        return {
            all,
            get: name => all().find(item => item.name === name),
            save(name, stops) {
                const trimmed = name.trim();
                if (!trimmed || trimmed.length > maxNameLen || !Array.isArray(stops) || !stops.length || !stops.every(validStop)) {
                    return false;
                }
                const next = [{ name: trimmed, stops, savedAt: Date.now() }, ...all().filter(item => item.name !== trimmed)];
                return write(next);
            },
            delete: name => write(all().filter(item => item.name !== name)),
        };
    },
};
