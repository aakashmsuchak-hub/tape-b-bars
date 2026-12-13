/// The definitional merge rule (packages/core/src/series/resolve.ts): a bucket's bar is a pure function
/// of the SET of inputs it has received. Arrival order and duplicates cannot change the result.
library;

import 'types.dart';

class FinalInput {
  const FinalInput(this.bar, this.rev);
  final Bar bar;
  final int rev;
}

class SnapshotInput {
  const SnapshotInput(this.bar, this.asOf, this.cutoff);
  final Bar bar;
  final int asOf;
  final int cutoff;
}

const int snapshotCutoffSlackMs = 5000;

class BucketInputs {
  const BucketInputs({required this.t, required this.finals, required this.snapshots, required this.ticks});
  final int t;
  final List<FinalInput> finals;
  final List<SnapshotInput> snapshots;
  final List<Tick> ticks;
}

/// Dedupe identity when the source gives no id. Only compared within one runtime, so the exact
/// number-to-string form need not match JavaScript.
String tickIdentity(Tick tick) =>
    tick.id != null ? 'id:${tick.id}' : '${tick.ts}|${tick.seq ?? ''}|${tick.p}|${tick.size ?? ''}';

int compareTicks(Tick a, Tick b) {
  if (a.ts != b.ts) return a.ts.compareTo(b.ts);
  final sa = a.seq ?? -1;
  final sb = b.seq ?? -1;
  if (sa != sb) return sa.compareTo(sb);
  if (a.p != b.p) return a.p.compareTo(b.p);
  return (a.size ?? -1).compareTo(b.size ?? -1);
}

double _nanSafe(double v) => v.isNaN ? double.negativeInfinity : v;

int _compareBarsLex(Bar a, Bar b) {
  int cmp(double x, double y) => x < y ? -1 : (x > y ? 1 : 0);
  for (final r in [cmp(a.c, b.c), cmp(a.h, b.h), cmp(a.l, b.l), cmp(a.o, b.o), cmp(_nanSafe(a.v), _nanSafe(b.v))]) {
    if (r != 0) return r;
  }
  return 0;
}

bool _sameBar(Bar a, Bar b) =>
    a.o == b.o && a.h == b.h && a.l == b.l && a.c == b.c && (a.v == b.v || (a.v.isNaN && b.v.isNaN));

/// Highest revision wins; equal revisions tie-break lexicographically.
({Bar finalBar, bool conflict}) pickFinal(List<FinalInput> finals) {
  var best = finals.first;
  var conflict = false;
  for (var i = 1; i < finals.length; i++) {
    final f = finals[i];
    if (!_sameBar(f.bar, best.bar)) conflict = true;
    if (f.rev > best.rev || (f.rev == best.rev && _compareBarsLex(f.bar, best.bar) > 0)) best = f;
  }
  return (finalBar: best.bar, conflict: conflict);
}

Bar? resolveProvisional(BucketInputs inp) {
  SnapshotInput? snap;
  for (final s in inp.snapshots) {
    if (snap == null || s.asOf > snap.asOf || (s.asOf == snap.asOf && _compareBarsLex(s.bar, snap.bar) > 0)) {
      snap = s;
    }
  }
  if (snap == null && inp.ticks.isEmpty) return null;

  // Canonical order makes floating-point volume sums exactly order-independent.
  final ticks = [...inp.ticks]..sort(compareTicks);
  var h = snap?.bar.h ?? double.negativeInfinity;
  var l = snap?.bar.l ?? double.infinity;
  var v = snap?.bar.v ?? double.nan;
  for (final tk in ticks) {
    if (tk.p > h) h = tk.p;
    if (tk.p < l) l = tk.p;
    if (tk.size != null && (snap == null || tk.ts > snap.asOf)) v = (v.isNaN ? 0.0 : v) + tk.size!;
  }
  final o = snap != null ? snap.bar.o : ticks.first.p;
  final last = ticks.isEmpty ? null : ticks.last;
  final c = last != null && (snap == null || last.ts > snap.cutoff) ? last.p : snap!.bar.c;
  return Bar(t: inp.t, o: o, h: h, l: l, c: c, v: v);
}

const double revisionEpsilon = 1e-9;

bool _differs(double a, double b) {
  if (a.isNaN || b.isNaN) return false;
  final scale = [1.0, a.abs(), b.abs()].reduce((x, y) => x > y ? x : y);
  return (a - b).abs() > revisionEpsilon * scale;
}

bool barsDiffer(Bar a, Bar b) => _differs(a.o, b.o) || _differs(a.h, b.h) || _differs(a.l, b.l) || _differs(a.c, b.c);

BarCell? resolveBucket(BucketInputs inp) {
  final provisional = resolveProvisional(inp);
  var flags = 0;
  if (inp.snapshots.isNotEmpty) flags |= BarFlag.snapshot;
  if (inp.ticks.isNotEmpty) flags |= BarFlag.ticks;

  if (inp.finals.isNotEmpty) {
    final picked = pickFinal(inp.finals);
    final f = picked.finalBar;
    flags |= BarFlag.finalBar;
    if (picked.conflict) flags |= BarFlag.conflict;
    if (provisional != null && barsDiffer(f, provisional)) flags |= BarFlag.revised;
    return BarCell(t: inp.t, o: f.o, h: f.h, l: f.l, c: f.c, v: f.v, flags: flags);
  }
  if (provisional == null) return null;
  return BarCell(t: provisional.t, o: provisional.o, h: provisional.h, l: provisional.l, c: provisional.c, v: provisional.v, flags: flags);
}

bool isValidBar(Bar b) {
  final maxOcl = [b.o, b.c, b.l].reduce((x, y) => x > y ? x : y);
  final minOc = b.o < b.c ? b.o : b.c;
  return b.o.isFinite &&
      b.h.isFinite &&
      b.l.isFinite &&
      b.c.isFinite &&
      (b.v.isNaN || (b.v.isFinite && b.v >= 0)) &&
      b.h >= maxOcl &&
      b.l <= minOc;
}

bool isValidTick(Tick t) =>
    t.ts > 0 && t.p.isFinite && (t.size == null || (t.size!.isFinite && t.size! >= 0));
