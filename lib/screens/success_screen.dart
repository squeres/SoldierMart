import 'package:flutter/material.dart';

import '../state/app_state.dart';
import '../theme/app_theme.dart';
import 'catalog_screen.dart';

class SuccessScreen extends StatelessWidget {
  const SuccessScreen({super.key, required this.code, this.partnerName, this.eta});

  final String code;

  /// Заказ у стороннего сервиса (доставка): название партнёра и когда привезут.
  final String? partnerName;
  final DateTime? eta;

  @override
  Widget build(BuildContext context) {
    final app = AppScope.of(context);
    final s = app.s;
    final cs = Theme.of(context).colorScheme;
    final partner = partnerName != null;
    final accent = partner ? Brand.delivery : cs.primary;
    final mins = eta == null ? null : (eta!.difference(DateTime.now()).inSeconds / 60).ceil().clamp(1, 600);

    return Scaffold(
      body: SafeArea(
        child: Center(
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 480),
            child: Padding(
              padding: const EdgeInsets.all(24),
              child: Column(
                mainAxisSize: MainAxisSize.min,
                children: [
                  Icon(partner ? Icons.delivery_dining : Icons.check_circle, size: 96, color: accent),
                  const SizedBox(height: 12),
                  Text(partner ? '${s.t('deliveryPlaced')} «$partnerName»' : s.t('orderPlaced'),
                      textAlign: TextAlign.center,
                      style: Theme.of(context)
                          .textTheme
                          .headlineMedium
                          ?.copyWith(fontWeight: FontWeight.bold)),
                  const SizedBox(height: 24),
                  Text(s.t('orderCode'),
                      style: Theme.of(context).textTheme.titleMedium),
                  const SizedBox(height: 8),
                  Container(
                    padding:
                        const EdgeInsets.symmetric(horizontal: 28, vertical: 14),
                    decoration: BoxDecoration(
                      color: partner ? Brand.deliveryBg : cs.primaryContainer,
                      borderRadius: BorderRadius.circular(16),
                    ),
                    child: Text(code,
                        style: TextStyle(
                            fontSize: 56,
                            letterSpacing: 8,
                            fontWeight: FontWeight.bold,
                            color: partner ? Brand.delivery : cs.onPrimaryContainer)),
                  ),
                  if (partner && mins != null) ...[
                    const SizedBox(height: 16),
                    Text('${s.t('deliveryEta')} $mins ${s.t('min')}',
                        style: const TextStyle(fontSize: 22, fontWeight: FontWeight.bold, color: Brand.delivery)),
                  ],
                  const SizedBox(height: 20),
                  Text(partner ? s.t('deliveryHint') : s.t('pickupHint'),
                      textAlign: TextAlign.center,
                      style: const TextStyle(fontSize: 18)),
                  const SizedBox(height: 8),
                  Text('${s.t('balance')}: ${s.money(app.balance)}',
                      style: TextStyle(fontSize: 18, color: cs.outline)),
                  const SizedBox(height: 28),
                  SizedBox(
                    width: double.infinity,
                    height: 64,
                    child: FilledButton(
                      onPressed: () => Navigator.of(context).pushReplacement(
                        MaterialPageRoute(builder: (_) => const CatalogScreen()),
                      ),
                      child: Text(s.t('newOrder'),
                          style: const TextStyle(fontSize: 22)),
                    ),
                  ),
                  const SizedBox(height: 10),
                  SizedBox(
                    width: double.infinity,
                    height: 56,
                    child: OutlinedButton.icon(
                      onPressed: app.logout,
                      icon: const Icon(Icons.logout),
                      label: Text(s.t('logout'),
                          style: const TextStyle(fontSize: 18)),
                    ),
                  ),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}
