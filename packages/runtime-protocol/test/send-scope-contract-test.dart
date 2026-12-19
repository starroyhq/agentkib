import 'dart:convert';
import 'dart:io';

import '../generated/remote_protocol.g.dart';

Map<String, Object?> fields(Object? value) => value as Map<String, Object?>;

void main() {
  final samples = fields(
    jsonDecode(
      File.fromUri(
        Platform.script.resolve('fixtures/send-scope.json'),
      ).readAsStringSync(),
    ),
  );
  final accessField =
      AgentKibRemoteContract.remoteSendScopeContract['accessField'];
  final liveField = AgentKibRemoteContract.remoteSendScopeContract['liveField'];
  final requestFields = fields(
    AgentKibRemoteContract.remoteSendScopeContract['requestFields'],
  );
  final expectedRef =
      fields(fields(requestFields['properties'])['expectedSendScope'])['\$ref']
          as String?;
  final defs = fields(requestFields['\$defs']);
  if (expectedRef != '#/\$defs/SendScope' ||
      jsonEncode(defs['SendScope']) !=
          jsonEncode(AgentKibRemoteContract.remoteSendScopeContract['schema'])) {
    throw StateError('Send scope requestFields \$ref did not resolve locally');
  }

  final legacy = fields(samples['legacy']);
  if (fields(legacy['access']).containsKey(accessField) ||
      SendScope.tryParse(fields(legacy['live'])[liveField]) != null ||
      [
        'send',
        'queueAdd',
      ].any((key) => fields(legacy[key]).containsKey('expectedSendScope'))) {
    throw StateError('Legacy examples must omit the entire send scope');
  }

  final scoped = fields(samples['scoped']);
  if (fields(scoped['access'])[accessField] !=
      AgentKibRemoteContract.remoteFeatureVersions['sendScopeVersion']) {
    throw StateError('Send scope access version did not negotiate');
  }
  final raw = fields(fields(scoped['live'])[liveField]);
  final scope = SendScope.tryParse(raw);
  if (scope == null || jsonEncode(scope.toJson()) != jsonEncode(raw)) {
    throw StateError('The live send scope did not round trip');
  }
  for (final key in ['send', 'queueAdd']) {
    final request = SendScope.tryParse(
      fields(scoped[key])['expectedSendScope'],
    );
    if (request == null ||
        jsonEncode(request.toJson()) != jsonEncode(scope.toJson())) {
      throw StateError('$key lost the original send scope');
    }
  }

  for (final invalid in samples['invalid'] as List<Object?>) {
    if (SendScope.tryParse(invalid) != null) {
      throw StateError('Accepted malformed send scope: $invalid');
    }
  }
  for (final key in raw.keys) {
    if (SendScope.tryParse({...raw, key: '𐐀' * 256}) == null ||
        SendScope.tryParse({...raw, key: '𐐀' * 257}) != null) {
      throw StateError('$key did not enforce the Unicode length limit');
    }
  }
}
