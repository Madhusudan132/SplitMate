"""Header-aware receipt text parser. Missing amounts are never invented."""
import re
from decimal import Decimal, InvalidOperation

CENT = Decimal('0.01')
NUM = re.compile(r'^(?:₹|Rs\.?|INR|\$|=|®)?\s*([+-]?\d[\d,]*(?:\.\d{1,2})?)$', re.I)
SUMMARY = [(k,re.compile(p,re.I)) for k,p in [
 ('subtotal',r'^(?:sub|sud)[\s-]*total\b'), ('cgst',r'^cgst\b'), ('sgst',r'^sgst\b'), ('igst',r'^igst\b'), ('gst',r'^gst\b(?!\s*(?:no|in))'), ('discount',r'^(?:discount|less)\b'), ('service_charge',r'^service\s*charge\b'), ('rounding_adjustment',r'^round\s*(?:off|ing)?\b'), ('taxable_amount',r'^taxable\s*amount\b'), ('total',r'^(?:grand\s*total|net\s*total|total)\b'), ('amount_payable',r'^amount\s*payable\b')]]
META = re.compile(r'^(?:receipt|invoice|tax invoice|bill\s*(?:no|date)|order\s*no|table|date|time|cashier|steward|no\.\s*of\s*pax|customer|name\s*:|payment|amount paid|transaction|upi|thank|visit again|you saved|save paper|\*+save|gstin|gst\s*no|fssai|ph\s*:|phone|mobile|address|counter)\b',re.I)
CATEGORY = re.compile(r'^(?:main course|starters?|breads?|rice\s*&\s*sides|drinks?|desserts?|beverages?|appetizers?|soups?|salads?)\s*:?$',re.I)
HEADER = re.compile(r'\b(?:s\.?\s*no\.?|slt|sl\.?|serial\s*(?:no)?|item(?:\s+description)?|description|product(?:\s+name)?|qty|quantity|unit\s*price|rate|price|amount|line\s*total|total)\b',re.I)

def amount(token):
    m=NUM.fullmatch(str(token).strip())
    if not m: return None
    try:
        v=Decimal(m.group(1).replace(',',''))
        return v.quantize(CENT) if v.is_finite() else None
    except InvalidOperation: return None

def fmt(v): return str(v.quantize(CENT))

def quantity(token):
    return int(token) if re.fullmatch(r'[1-9]\d{0,3}',token) else None

def header_layout(line):
    hits=[m.group().lower() for m in HEADER.finditer(line)]
    if not any(x.startswith(('item','description','product')) for x in hits): return None
    cols=[]; serial=False
    for x in hits:
        if x.startswith(('item','description','product')): continue
        if x.startswith(('s.','s no','sno','sl','serial')): serial=True
        elif x in ('qty','quantity'): cols.append('qty')
        elif x in ('rate','unit price','price'): cols.append('rate')
        else: cols.append('total')
    if not cols: return None
    if cols==['rate'] or cols==['qty','rate'] or cols==['rate','qty']:
        # A lone Price column is ambiguous when quantity exceeds one.
        pass
    return serial,cols

def make_item(name,q,total,rate=None,raw=None,review=False):
    name=name.strip(' -:|.,')
    if not re.search(r'[A-Za-z]',name) or META.match(name) or CATEGORY.fullmatch(name): return None
    if total is not None and total<0: total=None
    if rate is not None and rate<0: rate=None; review=True
    if rate is not None and total is not None and q is not None and abs(rate*q-total)>CENT: review=True
    out={'name':name,'quantity':q,'total_price':fmt(total) if total is not None else None,'needs_review':bool(review or total is None or q is None),'raw_price':raw}
    if rate is not None: out['unit_price']=fmt(rate)
    return out

def parse_row(line,layout=None):
    tokens=line.split()
    if layout:
        serial,cols=layout
        if serial:
            # Recover a serial number after a short OCR-noise prefix.
            match = re.match(r'^((?:[^\w\s]+\s*|[A-Za-z]\s+|\d+\s+){0,4})(\d{1,4})[.!)]?\s+(?=[A-Za-z])', line)
            if not match: return None
            prefix_review = bool(match.group(1).strip())
            tokens = line[match.end():].split()
        else:
            prefix_review = False
        # A numbered row with merged numeric columns can still retain its name and total.
        if serial and cols == ['qty','rate','total'] and len(tokens) >= 3:
            tail = amount(tokens[-1])
            merged = tokens[-2]
            if tail is not None and re.fullmatch(r'\d[\d,.]*[)\]}]+', merged):
                return make_item(' '.join(tokens[:-2]), None, tail, raw=tokens[-1], review=True)
        if len(tokens)<=len(cols): return None
        name=' '.join(tokens[:-len(cols)])
        vals=dict(zip(cols,tokens[-len(cols):]))
        q=quantity(vals['qty']) if 'qty' in vals else 1
        rate=amount(vals['rate']) if 'rate' in vals else None
        total=amount(vals['total']) if 'total' in vals else None
        recovered = q is None
        if recovered:
            if not serial or cols != ['qty','rate','total'] or total is None:
                return None
            if rate is not None and rate > 0 and total > 0:
                ratio = total / rate
                if ratio == ratio.to_integral_value() and 1 <= ratio <= 9999:
                    q = int(ratio)
        # Explicit unit rate permits a derived line total, but requires review.
        derived=False
        if 'total' not in vals and rate is not None:
            total=rate*q; derived=True
        return make_item(name,q,total,rate,vals.get('total'),prefix_review or recovered or derived or ('rate' in vals and rate is None))
    # Headerless rows: only accept a clearly monetary trailing token.
    if len(tokens)<2: return None
    raw=tokens[-1]; total=amount(raw)
    if total is None or total<0: return None
    if not re.search(r'[.,₹$]|^(?:rs|inr)',raw,re.I): return None
    name=' '.join(tokens[:-1]); q=1
    m=re.match(r'^(\d{1,3})\s*[x×]\s*(.+)$',name,re.I)
    if m: q=int(m[1]); name=m[2]
    return make_item(name,q,total,raw=raw,review=True)

def parse_receipt(raw_text):
    items=[]; summary={}; layout=None; finished=False
    for raw in raw_text.splitlines():
        line=' '.join(raw.split()).strip()
        if not line: continue
        line=re.sub(r'^mode\s*:\s*\w+\s+(?=total\b)','',line,flags=re.I)
        matched=False
        # Remove short leading OCR artifacts only before known summary labels.
        summary_line = re.sub(r'^(?:(?:[^\w\s]+|[A-Za-z]{1,2}|\d{1,2})\s+){1,4}(?=(?:su[bd][\s-]*total|discount|taxable\s*amount|[cis]?gst|grand\s*total|net\s*total|amount\s*payable)\b)', '', line, flags=re.I)
        for key,pattern in SUMMARY:
            if not pattern.match(summary_line): continue
            finished=True; matched=True
            tail=summary_line.split()[-1]; v=amount(tail)
            if v is None or (v<0 and key not in ('discount','rounding_adjustment')):
                summary[key+'_raw']=tail; summary[key+'_needs_review']=True
            else:
                if key=='discount': v=abs(v)
                if key in ('gst','cgst','sgst','igst') and key in summary:
                    v+=Decimal(summary[key])
                summary[key]=fmt(v)
                # Existing validator does not account for these fields yet.
                if key in ('gst','rounding_adjustment','amount_payable'):
                    summary[key+'_needs_review']=True
            break
        if matched or finished or META.match(line) or CATEGORY.fullmatch(line): continue
        new=header_layout(line)
        if new: layout=new; continue
        if not layout and re.search(r'\b(?:road|street|hubli|bengaluru|karnataka|gstin)\b',line,re.I): continue
        item=parse_row(line,layout)
        if item: items.append(item)
    return {'items':items,'summary':summary}
