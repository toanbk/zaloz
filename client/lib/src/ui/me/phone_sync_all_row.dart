import 'dart:async';

import 'package:material_ui/material_ui.dart';

import '../../domain/models.dart';
import '../../domain/services.dart';
import '../components/basics.dart';
import '../components/overlays.dart';
import '../l10n/strings.dart';
import '../theme/z_icons.dart';

/// Me tab row: pulls the last 14 days of every conversation from the phone.
/// Each request is confirmed on the phone, so progress shows "k/n".
class PhoneSyncAllRow extends StatefulWidget {
  const PhoneSyncAllRow({super.key, required this.session});

  final AccountSession session;

  @override
  State<PhoneSyncAllRow> createState() => _PhoneSyncAllRowState();
}

class _PhoneSyncAllRowState extends State<PhoneSyncAllRow> {
  PhoneSyncAllEvent? _sync;
  StreamSubscription<PhoneSyncAllEvent>? _sub;

  @override
  void initState() {
    super.initState();
    _listen();
  }

  @override
  void didUpdateWidget(PhoneSyncAllRow old) {
    super.didUpdateWidget(old);
    if (old.session != widget.session) {
      unawaited(_sub?.cancel());
      _listen();
    }
  }

  // The row is rebuilt when the user comes back to the tab; resume from the
  // session's latest event.
  void _listen() {
    _sync = widget.session.lastPhoneSyncAll;
    _sub = widget.session.phoneSyncAll.listen(_onEvent);
  }

  @override
  void dispose() {
    unawaited(_sub?.cancel());
    super.dispose();
  }

  void _onEvent(PhoneSyncAllEvent e) {
    if (!mounted) return;
    setState(() => _sync = e);
    final message = switch (e.status) {
      PhoneSyncStatus.done => e.added > 0 ? context.tr('phoneSyncAllDone', [e.added, e.threads]) : context.tr('phoneSyncAllNothing'),
      PhoneSyncStatus.rejected => context.tr('phoneSyncRejected'),
      PhoneSyncStatus.busy => context.tr('phoneSyncBusy'),
      PhoneSyncStatus.timeout => context.tr('phoneSyncTimeout'),
      PhoneSyncStatus.failed => context.tr('phoneSyncFailed'),
      PhoneSyncStatus.cancelled => context.tr('phoneSyncCancelled'),
      _ => null,
    };
    if (message != null) zToast(context, message);
  }

  bool get _running => _sync != null && !_sync!.status.isFinal;

  String _subtitle() {
    final s = _sync;
    if (s == null || s.status.isFinal) return context.tr('phoneSyncAllHint');
    final progress = switch (s.status) {
      PhoneSyncStatus.waitingConfirm => context.tr('phoneSyncAllConfirm', [s.step, s.steps]),
      PhoneSyncStatus.receiving => context.tr('phoneSyncReceiving', [s.received]),
      _ => context.tr('phoneSyncRequested'),
    };
    return '$progress · ${context.tr('phoneSyncCancelHint')}';
  }

  Future<void> _toggle() async {
    try {
      if (_running) {
        await widget.session.cancelPhoneSync();
      } else {
        setState(
          () => _sync = const PhoneSyncAllEvent(
            status: PhoneSyncStatus.requested,
            step: 1,
            steps: 1,
            conversations: 0,
            received: 0,
            added: 0,
            threads: 0,
          ),
        );
        await widget.session.startPhoneSyncAll();
      }
    } catch (_) {
      if (!mounted) return;
      setState(() => _sync = null);
      zToast(context, context.tr('phoneSyncFailed'));
    }
  }

  @override
  Widget build(BuildContext context) {
    return ZRow(
      key: const Key('mePhoneSyncAll'),
      icon: ZIcons.smartphone,
      title: context.tr('phoneSyncAllTitle'),
      subtitle: _subtitle(),
      trailing: _running ? const SizedBox(width: 18, height: 18, child: CircularProgressIndicator(strokeWidth: 2)) : null,
      onTap: _toggle,
    );
  }
}
