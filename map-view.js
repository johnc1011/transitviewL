globalThis.TransitMapView = {
    read(storage) {
        try {
            return Boolean(storage && storage.getItem('translink_show_all_on_map') === 'true');
        } catch (_) {
            return false;
        }
    },

    write(storage, value) {
        try {
            if (storage) storage.setItem('translink_show_all_on_map', String(!!value));
        } catch (_) {}
    },

    boundsRect(bounds) {
        const west = bounds.getWest();
        const east = bounds.getEast();
        const normalize = x => ((x + 180) % 360 + 360) % 360 - 180;
        const fullWorld = east - west >= 360;
        return {
            south: Math.max(-90, bounds.getSouth()),
            west: fullWorld ? -180 : normalize(west),
            north: Math.min(90, bounds.getNorth()),
            east: fullWorld ? 180 : normalize(east),
        };
    },

    params(bounds) {
        const r = this.boundsRect(bounds);
        return {
            showAll: '1',
            south: String(r.south),
            west: String(r.west),
            north: String(r.north),
            east: String(r.east),
        };
    },

    containsRect(rect, lat, lon) {
        const wrappedLon = ((lon + 180) % 360 + 360) % 360 - 180;
        const inLat = lat >= rect.south && lat <= rect.north;
        const inLon = rect.west <= rect.east
            ? (wrappedLon >= rect.west && wrappedLon <= rect.east)
            : (wrappedLon >= rect.west || wrappedLon <= rect.east);
        return inLat && inLon;
    },

    contains(bounds, lat, lon) {
        return this.containsRect(this.boundsRect(bounds), lat, lon);
    },

    startupPositions(map, positions, now) {
        const maxVehicles = globalThis.TRANSIT_CONFIG?.map?.maxVehicles ?? 100;
        const rect = this.boundsRect(map.getBounds());
        const center = map.getCenter();
        return positions
            .filter(v => v.position_expires_at > now && this.containsRect(rect, v.lat, v.lon))
            .map(v => ({ vehicle: v, distance: map.distance(center, [v.lat, v.lon]) }))
            .sort((a, b) => a.distance - b.distance)
            .slice(0, maxVehicles)
            .map(({ vehicle }) => vehicle);
    },
};
