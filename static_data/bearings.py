import math

def bearing_for_shape(lat, lon, coords):
    if len(coords) < 2: return None
    def dist(point):
        return (point[0]-lat)**2 + ((point[1]-lon)*math.cos(math.radians(lat)))**2
    i = min(range(len(coords)), key=lambda n: dist(coords[n]))
    a = coords[i]
    def different(p): return abs(p[0]-a[0]) > 0.00001 or abs(p[1]-a[1]) > 0.00001
    ahead = next((p for p in coords[i+1:] if different(p)), None)
    if ahead is not None: b = ahead
    else:
        behind = next((p for p in reversed(coords[:i]) if different(p)), None)
        if behind is None: return None
        a, b = behind, a
    p1,p2 = math.radians(a[0]),math.radians(b[0]); delta = math.radians(b[1]-a[1])
    return round((math.degrees(math.atan2(math.sin(delta)*math.cos(p2), math.cos(p1)*math.sin(p2)-math.sin(p1)*math.cos(p2)*math.cos(delta)))+360)%360, 1)
