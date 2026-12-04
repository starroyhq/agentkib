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
    if (sample.key == 'unconfirmedSettings' &&
        (state!.reconciliation is! SessionReconciliationUnconfirmed ||
            state.controls.send is! SessionControlEnabled ||
            state.controls.settings is! SessionControlEnabled)) {
      throw StateError('Historical receipt changed the available controls');
    }
    if (sample.key == 'terminalWaitingForSendAck' &&
        state!.reconciliation is! SessionReconciliationInProgress) {
      throw StateError('Active reconciliation was lost');
    }
    if (sample.key == 'writerCleanupUnconfirmed') {
      final send = state!.controls.send as SessionControlDisabled;
      if (state.reconciliation != null ||
          send.recoveries.length != 2 ||
          (send.recoveries.first as SessionControlActionRecovery).action !=
              SessionRecoveryAction.endProcess ||
          (send.recoveries.last as SessionControlActionRecovery).action !=
              SessionRecoveryAction.fork) {
        throw StateError('Cleanup recovery choices lost their order');
      }
    }
    if (sample.key == 'writerCleanupHostRestartWithFork' ||
        sample.key == 'writerCleanupHostRestartOnly') {
      final mayFork = sample.key == 'writerCleanupHostRestartWithFork';
      final send = state!.controls.send as SessionControlDisabled;
      if (send.reason != SessionControlReason.writerUnconfirmed ||
          send.recoveries.length != (mayFork ? 2 : 1) ||
          (send.recoveries.last as SessionControlAutomaticRecovery).signal !=
              SessionRecoverySignal.hostRestart ||
          (state.controls.fork is SessionControlEnabled) != mayFork ||
          (mayFork &&
              (send.recoveries.first as SessionControlActionRecovery).action !=
                  SessionRecoveryAction.fork)) {
        throw StateError('Host restart or authorized fork recovery was lost');
      }
    }
  }

  final worker = states['managedWorker'] as Map<String, Object?>;
  final live = worker['live'] as Map<String, Object?>;
  final state = live['state'] as Map<String, Object?>;
  final controls = state['controls'] as Map<String, Object?>;
  final futureRecoveries = fixture('session-state-future-recoveries');
  for (final entry in futureRecoveries.entries) {
    final sample = entry.value as Map<String, Object?>;
    final send = sample['send'] as Map<String, Object?>;
    final value = {
      ...state,
      'controls': {...controls, 'send': send},
    };
    final parsed = SessionState.tryParse(value);
    final actual = parsed?.controls.send;
    if (actual is! SessionControlDisabled ||
        actual.reason.value != send['reason'] ||
        jsonEncode([
              for (final recovery in actual.recoveries)
                switch (recovery) {
                  SessionControlActionRecovery(:final action) => {
                    'kind': recovery.kind,
                    'action': action.value,
                  },
                  SessionControlAutomaticRecovery(:final signal) => {
                    'kind': recovery.kind,
                    'signal': signal.value,
                  },
                  SessionControlTerminalRecovery() => {'kind': recovery.kind},
                },
            ]) !=
            jsonEncode(sample['expected'])) {
      throw StateError(
        '${entry.key}: changed state or kept an unknown recovery',
      );
    }
  }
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
    '${states.length + invalid.length + futureRecoveries.length} session-state cases passed',
  );
}
