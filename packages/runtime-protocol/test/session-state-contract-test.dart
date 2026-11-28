import 'dart:convert';
import 'dart:io';

import '../generated/remote_protocol.g.dart';

Map<String, Object?> fixture(String name) =>
    jsonDecode(
          File.fromUri(
            Platform.script.resolve('fixtures/$name.json'),
          ).readAsStringSync(),
        )
        as Map<String, Object?>;

void main() {
  final states = fixture('session-state');
  for (final sample in states.entries) {
    final fields = sample.value as Map<String, Object?>;
    final live = fields['live'] as Map<String, Object?>;
    final state = SessionState.tryParse(live['state']);
    if ((state != null) != (sample.key != 'legacy')) {
      throw StateError('${sample.key}: unexpected decoding result');
    }
    if (sample.key == 'managedWorker' &&
        (state!.controls.assign as SessionControlDisabled).detail !=
            'session-is-a-worker') {
      throw StateError('Worker assignment reason was lost');
    }
    if (sample.key == 'workspaceMismatchWithFork') {
      final send = state!.controls.send as SessionControlDisabled;
      if (send.reason != SessionControlReason.handoverWorkspaceMismatch ||
          send.recoveries.length != 2 ||
          send.recoveries.first is! SessionControlTerminalRecovery ||
          (send.recoveries.last as SessionControlActionRecovery).action !=
              SessionRecoveryAction.fork ||
          state.controls.fork is! SessionControlEnabled) {
        throw StateError('Workspace mismatch lost its status or verified fork');
      }
    }
    if (sample.key == 'writerCleanupUnconfirmed') {
      final reconcile = state!.controls.reconcile as SessionControlDisabled;
      final reconciliation = state.reconciliation;
      final liveReconciliation = SessionReconciliation.fromJson(
        live['reconciliation'],
      );
      if (reconcile.recoveries.length != 2 ||
          (reconcile.recoveries.first as SessionControlActionRecovery).action !=
              SessionRecoveryAction.endProcess ||
          (reconcile.recoveries.last as SessionControlActionRecovery).action !=
              SessionRecoveryAction.fork ||
          state.controls.endProcess is! SessionControlEnabled ||
          state.controls.fork is! SessionControlEnabled ||
          reconciliation is! SessionReconciliationFailed ||
          reconciliation.reason !=
              SessionReconciliationFailureReason.writerUnconfirmed ||
          liveReconciliation is! SessionReconciliationFailed ||
          liveReconciliation.reason != reconciliation.reason) {
        throw StateError(
          'Cleanup recovery lost its failure or ordered choices',
        );
      }
    }
    if (sample.key == 'reconcilingSettings') {
      final reconcile = state!.controls.reconcile as SessionControlDisabled;
      if (state.reconciliation is! SessionReconciliationInProgress ||
          SessionReconciliation.fromJson(live['reconciliation'])
              is! SessionReconciliationInProgress ||
          reconcile.reason != SessionControlReason.reconciling ||
          (reconcile.recoveries.single as SessionControlAutomaticRecovery)
                  .signal !=
              SessionRecoverySignal.reconcileReady ||
          state.controls.send is! SessionControlEnabled) {
        throw StateError('In-progress reconciliation changed unrelated access');
      }
    }
    if (sample.key == 'unconfirmedSettings' &&
        (!live.containsKey('reconciliation') ||
            state!.reconciliation != null)) {
      throw StateError('Explicit reconciliation clearance failed to decode');
    }
  }

  final worker = states['managedWorker'] as Map<String, Object?>;
  final live = worker['live'] as Map<String, Object?>;
  final state = live['state'] as Map<String, Object?>;
  final controls = state['controls'] as Map<String, Object?>;
  final invalid = fixture('session-state-invalid');
  for (final entry in invalid.entries) {
    final fields = entry.value as Map<String, Object?>;
    final controlChanges = fields['controls'] as Map<String, Object?>?;
    final value = {
      ...state,
      ...fields,
      'controls': {...controls, ...?controlChanges},
    };
    if (SessionState.tryParse(value) != null) {
      throw StateError('${entry.key}: accepted an invalid state');
    }
  }
  stdout.writeln(
    '${states.length + invalid.length} session-state cases passed',
  );
}
