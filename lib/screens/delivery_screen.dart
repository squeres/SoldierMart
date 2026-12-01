import 'package:flutter/material.dart';

import '../models/partner.dart';
import '../services/api_client.dart';
import '../state/app_state.dart';
import '../theme/app_theme.dart';
import 'success_screen.dart';

/// Заголовок на оранжевой панели: белый (в общей теме он тёмный).
const _barTitle = TextStyle(color: Brand.white, fontSize: 22, fontWeight: FontWeight.w800);

/// Доставка от сторонних сервисов: список заведений. Это не товары магазина,
/// поэтому экран окрашен в свой (оранжевый) цвет.
class DeliveryScreen extends StatefulWidget {
  const DeliveryScreen({super.key});

  @override
  State<DeliveryScreen> createState() => _DeliveryScreenState();
}

class _DeliveryScreenState extends State<DeliveryScreen> {
  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) AppScope.of(context).loadPartners();
    });
  }

  @override
  Widget build(BuildContext context) {
    final app = AppScope.of(context);
    final s = app.s;
    final list = app.partners;

    Widget body;
    if (list.isEmpty && app.partnersLoading) {
      body = const Center(child: CircularProgressIndicator(color: Brand.delivery));
    } else if (list.isEmpty && app.partnersFailed) {
      body = Center(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Text(s.t('deliveryFailed'), style: Theme.of(context).textTheme.titleLarge),
            const SizedBox(height: 16),
            FilledButton.icon(
              style: FilledButton.styleFrom(backgroundColor: Brand.delivery),
              onPressed: app.loadPartners,
              icon: const Icon(Icons.refresh),
              label: Text(s.t('retry'), style: const TextStyle(fontSize: 18)),
            ),
          ],
        ),
      );
    } else if (list.isEmpty) {
      body = Center(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            const Icon(Icons.delivery_dining, size: 80, color: Brand.delivery),
            const SizedBox(height: 12),
            Text(s.t('deliveryEmpty'), style: Theme.of(context).textTheme.titleLarge),
          ],
        ),
      );
    } else {
      body = ListView(
        padding: const EdgeInsets.all(12),
        children: [
          _Note(text: s.t('deliverySub')),
          const SizedBox(height: 12),
          for (final p in list)
            Padding(
              padding: const EdgeInsets.only(bottom: 12),
              child: _PartnerCard(partner: p),
            ),
        ],
      );
    }

    return Scaffold(
      appBar: AppBar(
        toolbarHeight: 64,
        backgroundColor: Brand.delivery,
        foregroundColor: Brand.white,
        titleTextStyle: _barTitle,
        title: Row(children: [
          const Icon(Icons.delivery_dining, size: 30),
          const SizedBox(width: 10),
          Text(s.t('delivery')),
        ]),
      ),
      body: body,
    );
  }
}

class _Note extends StatelessWidget {
  const _Note({required this.text});
  final String text;

  @override
  Widget build(BuildContext context) => Container(
        padding: const EdgeInsets.all(14),
        decoration: BoxDecoration(color: Brand.deliveryBg, borderRadius: BorderRadius.circular(14)),
        child: Row(children: [
          const Icon(Icons.info_outline, color: Brand.delivery),
          const SizedBox(width: 10),
          Expanded(
            child: Text(text,
                style: const TextStyle(fontSize: 16, color: Brand.delivery, fontWeight: FontWeight.w600)),
          ),
        ]),
      );
}

class _PartnerCard extends StatelessWidget {
  const _PartnerCard({required this.partner});
  final Partner partner;

  @override
  Widget build(BuildContext context) {
    final app = AppScope.of(context);
    final s = app.s;
    final inCart = app.partnerCartId == partner.id ? app.partnerCount : 0;
    return Card(
      margin: EdgeInsets.zero,
      shape: RoundedRectangleBorder(
        borderRadius: BorderRadius.circular(16),
        side: const BorderSide(color: Brand.delivery, width: 1.5),
      ),
      clipBehavior: Clip.antiAlias,
      child: InkWell(
        onTap: () => Navigator.of(context).push(
          MaterialPageRoute(builder: (_) => PartnerMenuScreen(partnerId: partner.id)),
        ),
        child: Padding(
          padding: const EdgeInsets.all(16),
          child: Row(
            children: [
              Container(
                width: 72,
                height: 72,
                decoration: BoxDecoration(color: Brand.deliveryBg, borderRadius: BorderRadius.circular(14)),
                child: const Icon(Icons.lunch_dining, size: 42, color: Brand.delivery),
              ),
              const SizedBox(width: 14),
              Expanded(
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(partner.name, style: const TextStyle(fontSize: 20, fontWeight: FontWeight.bold)),
                    if (partner.description.isNotEmpty)
                      Text(partner.description, style: const TextStyle(fontSize: 15)),
                    const SizedBox(height: 4),
                    Text(
                      '~${partner.etaMinutes} ${s.t('min')}'
                      '${partner.minOrder > 0 ? ' · ${s.t('minOrder')} ${s.money(partner.minOrder)}' : ''}',
                      style: const TextStyle(fontSize: 15, color: Brand.delivery, fontWeight: FontWeight.w600),
                    ),
                  ],
                ),
              ),
              if (inCart > 0)
                Badge(
                  backgroundColor: Brand.delivery,
                  label: Text('$inCart'),
                  child: const Icon(Icons.shopping_bag, color: Brand.delivery, size: 30),
                )
              else
                const Icon(Icons.chevron_right, size: 32),
            ],
          ),
        ),
      ),
    );
  }
}

/// Меню партнёра и оформление заказа.
class PartnerMenuScreen extends StatelessWidget {
  const PartnerMenuScreen({super.key, required this.partnerId});
  final String partnerId;

  Future<void> _order(BuildContext context, AppState app, Partner p) async {
    final r = await app.placePartnerOrder();
    if (!context.mounted) return;
    if (r.ok) {
      Navigator.of(context).pushReplacement(MaterialPageRoute(
        builder: (_) => SuccessScreen(code: r.code!, partnerName: p.name, eta: r.eta),
      ));
      return;
    }
    if (r.failure == OrderFailure.sessionExpired) return;
    final key = switch (r.failure) {
      OrderFailure.insufficientFunds => 'notEnough',
      OrderFailure.belowMinimum => 'belowMin',
      OrderFailure.unavailable => 'deliveryUnavailable',
      OrderFailure.network => 'networkError',
      _ => 'serverError',
    };
    ScaffoldMessenger.of(context).showSnackBar(
      SnackBar(content: Text(app.s.t(key), style: const TextStyle(fontSize: 16))),
    );
  }

  @override
  Widget build(BuildContext context) {
    final app = AppScope.of(context);
    final s = app.s;
    final p = app.partnerById(partnerId);
    if (p == null) {
      return Scaffold(
        appBar: AppBar(backgroundColor: Brand.delivery, foregroundColor: Brand.white, titleTextStyle: _barTitle),
        body: Center(child: Text(s.t('deliveryUnavailable'), style: Theme.of(context).textTheme.titleLarge)),
      );
    }
    final mine = app.partnerCartId == p.id;
    final total = mine ? app.partnerTotal : 0;
    final belowMin = total > 0 && total < p.minOrder;
    final tooMuch = total > app.balance;

    return Scaffold(
      appBar: AppBar(
        toolbarHeight: 64,
        backgroundColor: Brand.delivery,
        foregroundColor: Brand.white,
        titleTextStyle: _barTitle,
        title: Text(p.name),
        actions: [
          if (mine && app.partnerCount > 0)
            TextButton.icon(
              style: TextButton.styleFrom(foregroundColor: Brand.white),
              onPressed: app.clearPartnerCart,
              icon: const Icon(Icons.delete_outline),
              label: Text(s.t('clear')),
            ),
          const SizedBox(width: 8),
        ],
      ),
      body: ListView(
        padding: const EdgeInsets.all(12),
        children: [
          _Note(text: '${s.t('deliveryNotShop')} ${s.t('deliveryEta')} ${p.etaMinutes} ${s.t('min')}.'),
          const SizedBox(height: 8),
          for (final it in p.items) _ItemTile(partner: p, item: it),
        ],
      ),
      bottomNavigationBar: !mine || app.partnerCount == 0
          ? null
          : SafeArea(
              child: Padding(
                padding: const EdgeInsets.all(12),
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    Row(
                      mainAxisAlignment: MainAxisAlignment.spaceBetween,
                      children: [
                        Text('${s.t('deliveryCart')} · ${app.partnerCount} ${s.t('pcs')}',
                            style: const TextStyle(fontSize: 20)),
                        Text(s.money(total), style: const TextStyle(fontSize: 26, fontWeight: FontWeight.bold)),
                      ],
                    ),
                    Row(
                      mainAxisAlignment: MainAxisAlignment.spaceBetween,
                      children: [
                        Text(s.t('balance'), style: TextStyle(color: Theme.of(context).colorScheme.outline, fontSize: 16)),
                        Text(s.money(app.balance), style: TextStyle(color: Theme.of(context).colorScheme.outline, fontSize: 16)),
                      ],
                    ),
                    if (belowMin || tooMuch)
                      Padding(
                        padding: const EdgeInsets.only(top: 6),
                        child: Text(
                          tooMuch ? s.t('notEnough') : '${s.t('belowMin')}: ${s.money(p.minOrder)}',
                          style: TextStyle(color: Theme.of(context).colorScheme.error, fontSize: 16),
                        ),
                      ),
                    const SizedBox(height: 10),
                    SizedBox(
                      width: double.infinity,
                      height: 64,
                      child: FilledButton.icon(
                        style: FilledButton.styleFrom(backgroundColor: Brand.delivery),
                        onPressed: !belowMin && !tooMuch && !app.placingPartnerOrder ? () => _order(context, app, p) : null,
                        icon: app.placingPartnerOrder
                            ? const SizedBox(width: 26, height: 26, child: CircularProgressIndicator(strokeWidth: 3, color: Brand.white))
                            : const Icon(Icons.delivery_dining, size: 28),
                        label: Text(s.t('deliveryOrder'), style: const TextStyle(fontSize: 22)),
                      ),
                    ),
                  ],
                ),
              ),
            ),
    );
  }
}

class _ItemTile extends StatelessWidget {
  const _ItemTile({required this.partner, required this.item});
  final Partner partner;
  final PartnerItem item;

  @override
  Widget build(BuildContext context) {
    final app = AppScope.of(context);
    final s = app.s;
    final qty = app.partnerCartId == partner.id ? app.partnerQtyOf(item) : 0;
    void add() {
      final switching = app.partnerCartId != null && app.partnerCartId != partner.id;
      app.addPartnerItem(partner, item);
      if (switching) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(s.t('deliveryOtherPartner'), style: const TextStyle(fontSize: 16))),
        );
      }
    }

    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 6),
      child: Row(
        children: [
          Container(
            width: 64,
            height: 64,
            decoration: BoxDecoration(color: Brand.deliveryBg, borderRadius: BorderRadius.circular(12)),
            child: Icon(item.icon, size: 34, color: Brand.delivery),
          ),
          const SizedBox(width: 12),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(item.name(app.lang), style: const TextStyle(fontSize: 18, fontWeight: FontWeight.w600)),
                if (item.description.isNotEmpty) Text(item.description, style: const TextStyle(fontSize: 14)),
                Text(s.money(item.price),
                    style: const TextStyle(fontSize: 18, fontWeight: FontWeight.bold, color: Brand.delivery)),
              ],
            ),
          ),
          if (qty == 0)
            SizedBox(
              height: 48,
              child: FilledButton(
                style: FilledButton.styleFrom(backgroundColor: Brand.delivery),
                onPressed: add,
                child: Text(s.t('add'), style: const TextStyle(fontSize: 16)),
              ),
            )
          else
            Row(mainAxisSize: MainAxisSize.min, children: [
              IconButton.filledTonal(iconSize: 26, onPressed: () => app.removePartnerItem(item), icon: const Icon(Icons.remove)),
              SizedBox(
                width: 40,
                child: Center(child: Text('$qty', style: const TextStyle(fontSize: 20, fontWeight: FontWeight.bold))),
              ),
              IconButton.filledTonal(
                iconSize: 26,
                onPressed: qty < AppState.maxPartnerQty ? add : null,
                icon: const Icon(Icons.add),
              ),
            ]),
        ],
      ),
    );
  }
}
