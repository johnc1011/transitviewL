"""Decode GTFS realtime feeds for the collector."""
from google.protobuf.json_format import MessageToDict
from google.transit import gtfs_realtime_pb2 as pb


def _validated_feed(content):
    f = pb.FeedMessage()
    f.ParseFromString(content)
    if not f.IsInitialized():
        raise ValueError('Incomplete GTFS realtime message')
    if f.header.incrementality == pb.FeedHeader.DIFFERENTIAL:
        raise ValueError('DIFFERENTIAL feed needs merging; keeping previous full snapshot')
    return f


def _protobuf_dict(message):
    return MessageToDict(message, preserving_proto_field_name=True, use_integers_for_enums=True)


def parse_raw_feed(content):
    return _protobuf_dict(_validated_feed(content))


def _stop_time_event(event):
    if event.HasField('delay'):
        return {'delay': event.delay}
    if event.HasField('time'):
        return {'time': str(event.time)}
    return None


def parse_trip_updates(content):
    """Extract only the TripUpdates fields used by the arrival engine."""
    f = _validated_feed(content)
    header = {}
    if f.header.HasField('gtfs_realtime_version'):
        header['gtfs_realtime_version'] = f.header.gtfs_realtime_version
    if f.header.HasField('timestamp'):
        header['timestamp'] = str(f.header.timestamp)
    entities = []
    for entity in f.entity:
        if not entity.HasField('trip_update'):
            continue
        tu = entity.trip_update
        trip = {}
        t = tu.trip
        if t.HasField('trip_id'):
            trip['trip_id'] = t.trip_id
        if t.HasField('start_date'):
            trip['start_date'] = t.start_date
        if t.HasField('schedule_relationship') and t.schedule_relationship != 0:
            trip['schedule_relationship'] = t.schedule_relationship
        out = {'trip': trip}
        if tu.HasField('vehicle') and tu.vehicle.HasField('id'):
            out['vehicle'] = {'id': tu.vehicle.id}
        if tu.HasField('delay'):
            out['delay'] = tu.delay
        if tu.stop_time_update:
            stops = []
            for s in tu.stop_time_update:
                st = {}
                if s.HasField('stop_sequence'):
                    st['stop_sequence'] = s.stop_sequence
                if s.HasField('stop_id'):
                    st['stop_id'] = s.stop_id
                if s.HasField('schedule_relationship') and s.schedule_relationship != 0:
                    st['schedule_relationship'] = s.schedule_relationship
                if s.HasField('arrival'):
                    ev = _stop_time_event(s.arrival)
                    if ev is not None:
                        st['arrival'] = ev
                if s.HasField('departure'):
                    ev = _stop_time_event(s.departure)
                    if ev is not None:
                        st['departure'] = ev
                stops.append(st)
            out['stop_time_update'] = stops
        entities.append({'trip_update': out})
    return {'header': header, 'entity': entities}
