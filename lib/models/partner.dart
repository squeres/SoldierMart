import 'package:flutter/material.dart';

import '../data/catalog.dart';

/// Сторонний сервис (например, доставка фастфуда). Это не товары магазина:
/// еду готовит и привозит партнёр, выдаёт дежурный по коду, когда привезли.
class Partner {
  const Partner({
    required this.id,
    required this.name,
    required this.description,
    required this.etaMinutes,
    required this.minOrder,
    required this.items,
  });

  factory Partner.fromJson(Map<String, dynamic> j) => Partner(
        id: j['id'] as String,
        name: j['name'] as String,
        description: (j['description'] as String?) ?? '',
        etaMinutes: (j['etaMinutes'] as num?)?.toInt() ?? 60,
        minOrder: (j['minOrder'] as num?)?.toInt() ?? 0,
        items: [
          for (final i in ((j['items'] as List?) ?? const []).cast<Map<String, dynamic>>())
            PartnerItem.fromJson(i),
        ],
      );

  final String id;
  final String name;
  final String description;

  /// Примерное время доставки, минут.
  final int etaMinutes;

  /// Минимальная сумма заказа, тенге (0 — без минимума).
  final int minOrder;
  final List<PartnerItem> items;
}

class PartnerItem {
  const PartnerItem({
    required this.id,
    required this.nameRu,
    required this.nameKk,
    required this.description,
    required this.price,
    required this.icon,
  });

  factory PartnerItem.fromJson(Map<String, dynamic> j) => PartnerItem(
        id: j['id'] as String,
        nameRu: j['nameRu'] as String,
        nameKk: (j['nameKk'] as String?) ?? j['nameRu'] as String,
        description: (j['description'] as String?) ?? '',
        price: (j['price'] as num).toInt(),
        icon: kIcons[j['icon']] ?? Icons.fastfood,
      );

  final String id;
  final String nameRu;
  final String nameKk;
  final String description;
  final int price;
  final IconData icon;

  String name(String lang) => lang == 'kk' ? nameKk : nameRu;
}

class PartnerLine {
  PartnerLine(this.item, this.qty);
  final PartnerItem item;
  int qty;
  int get total => item.price * qty;
}
