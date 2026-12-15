from decimal import Decimal, InvalidOperation

CENT = Decimal('0.01')
ZERO = Decimal('0.00')

def to_amount(value):
    if value is None or isinstance(value, bool):
        return None
    try:
        n = Decimal(str(value).replace(',', '').strip())
        return n.quantize(CENT) if n.is_finite() else None
    except (InvalidOperation, TypeError, ValueError):
        return None

def money(value):
    return str(value.quantize(CENT)) if value is not None else None

def validate_receipt(items, summary):
    detected = ZERO
    missing, review, issues, suggestions = [], [], [], []
    for i, item in enumerate(items):
        price = to_amount(item.get('total_price'))
        if price is None or price < 0:
            missing.append(i)
        else:
            detected += price
        unit = to_amount(item.get('unit_price'))
        qty = to_amount(item.get('quantity'))
        if (item.get('needs_review') or qty is None or qty <= 0 or
            (unit is not None and price is not None and qty is not None and abs(unit * qty - price) > CENT)):
            review.append(i)
    subtotal = to_amount(summary.get('subtotal'))
    total = to_amount(summary.get('total'))
    payable = to_amount(summary.get('amount_payable'))
    keys = ('cgst','sgst','igst','gst','service_charge','discount','rounding_adjustment')
    adjustments = ZERO
    valid = True
    for key in keys:
        if key not in summary and not summary.get(key+'_needs_review'):
            continue
        n = to_amount(summary.get(key))
        if n is None or (n < 0 and key not in ('discount','rounding_adjustment')):
            valid = False
            issues.append('Unreadable or invalid '+key)
            continue
        adjustments += -abs(n) if key == 'discount' else n
    rounding = to_amount(summary.get('rounding_adjustment')) or ZERO
    expected, compared = subtotal, 'subtotal' if subtotal is not None else None
    if expected is None and valid:
        if payable is not None:
            expected, compared = payable-adjustments, 'amount_payable_minus_adjustments'
        elif total is not None:
            expected = total-adjustments+(rounding if 'amount_payable' in summary else ZERO)
            compared = 'total_minus_adjustments' if any(k in summary for k in keys) else 'total'
    diff = detected-expected if expected is not None and not missing and items else None
    matches = abs(diff)<=CENT if diff is not None else None
    base = subtotal if subtotal is not None else detected if items and not missing else None
    calculated = base+adjustments if base is not None and valid else None
    grand_matches = None
    if calculated is not None:
        for field, printed, target in [('total',total,calculated-rounding if payable is not None else calculated),('amount_payable',payable,calculated)]:
            if printed is None: continue
            ok = abs(printed-target)<=CENT
            grand_matches = ok if grand_matches is None else grand_matches and ok
            if not ok:
                issues.append(field+' does not match calculated amount')
                raw = money(printed)
                if raw.startswith('7') and to_amount(raw[1:]) == target and matches is True:
                    suggestions.append({'field':field,'original':raw,'suggested':money(target),'reason':'Possible rupee symbol recognized as 7; verify against receipt.'})
    if subtotal is not None and subtotal < 0: issues.append('Negative subtotal')
    if not items: issues.append('No items extracted')
    if 'gst' in summary and any(k in summary for k in ('cgst','sgst','igst')):
        issues.append('Generic and component GST both present; check for duplicate tax')
    count = summary.get('printed_item_count')
    if count is not None and to_amount(count) != Decimal(len(items)):
        issues.append('Printed item count differs from extracted rows')
    summary_review = any(k.endswith('_needs_review') and v for k,v in summary.items())
    needs = bool(missing or review or issues or summary_review or matches is not True)
    message = ('Some item prices are missing. Review them before splitting.' if missing else
               'Extracted item prices do not match the printed receipt amount.' if matches is False else
               'Could not verify the receipt total.' if matches is None else
               'Review receipt amounts and OCR warnings before splitting.' if needs else
               'Amounts are consistent with the printed receipt.')
    return {'detected_total':money(detected),'subtotal_matches':matches,'difference':money(diff),
            'compared_with':compared,'expected_amount':money(expected),'missing_price_indices':missing,
            'review_item_indices':review,'needs_review':needs,'ready_to_split':not needs,'message':message,
            'calculated_grand_total':money(calculated),'grand_total_matches':grand_matches,
            'issues':issues,'suggested_corrections':suggestions}
