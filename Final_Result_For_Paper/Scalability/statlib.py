"""Dependency-free statistics: Student-t quantiles/CDF and OLS with inference.
No numpy/scipy on this host, so everything is implemented from scratch and
cross-checked against known table values in __main__."""
import math

# ---------------------------------------------------------------- incomplete beta
def _betacf(a, b, x, itmax=300, eps=3e-16):
    qab, qap, qam = a + b, a + 1.0, a - 1.0
    c = 1.0
    d = 1.0 - qab * x / qap
    if abs(d) < 1e-300:
        d = 1e-300
    d = 1.0 / d
    h = d
    for m in range(1, itmax + 1):
        m2 = 2 * m
        aa = m * (b - m) * x / ((qam + m2) * (a + m2))
        d = 1.0 + aa * d
        if abs(d) < 1e-300:
            d = 1e-300
        c = 1.0 + aa / c
        if abs(c) < 1e-300:
            c = 1e-300
        d = 1.0 / d
        h *= d * c
        aa = -(a + m) * (qab + m) * x / ((a + m2) * (qap + m2))
        d = 1.0 + aa * d
        if abs(d) < 1e-300:
            d = 1e-300
        c = 1.0 + aa / c
        if abs(c) < 1e-300:
            c = 1e-300
        d = 1.0 / d
        de = d * c
        h *= de
        if abs(de - 1.0) < eps:
            break
    return h


def betainc(a, b, x):
    """Regularised incomplete beta I_x(a,b)."""
    if x <= 0.0:
        return 0.0
    if x >= 1.0:
        return 1.0
    lbeta = math.lgamma(a + b) - math.lgamma(a) - math.lgamma(b)
    front = math.exp(lbeta + a * math.log(x) + b * math.log1p(-x))
    if x < (a + 1.0) / (a + b + 2.0):
        return front * _betacf(a, b, x) / a
    return 1.0 - math.exp(lbeta + b * math.log1p(-x) + a * math.log(x)) * _betacf(b, a, 1.0 - x) / b


def t_cdf(t, df):
    x = df / (df + t * t)
    p = 0.5 * betainc(df / 2.0, 0.5, x)
    return 1.0 - p if t > 0 else p


def t_sf2(t, df):
    """Two-sided p-value P(|T| >= |t|)."""
    return 2.0 * (1.0 - t_cdf(abs(t), df))


def t_ppf(q, df):
    """Inverse CDF by bisection (monotone, so this is exact to 1e-10)."""
    lo, hi = -1e3, 1e3
    for _ in range(200):
        mid = 0.5 * (lo + hi)
        if t_cdf(mid, df) < q:
            lo = mid
        else:
            hi = mid
    return 0.5 * (lo + hi)


def tcrit95(df):
    return t_ppf(0.975, df)


# ---------------------------------------------------------------- descriptives
def describe(xs):
    xs = [float(x) for x in xs]
    n = len(xs)
    if n == 0:
        return None
    m = sum(xs) / n
    if n > 1:
        var = sum((x - m) ** 2 for x in xs) / (n - 1)
        sd = math.sqrt(var)
        sem = sd / math.sqrt(n)
        h = tcrit95(n - 1) * sem
    else:
        sd = sem = h = float("nan")
    s = sorted(xs)
    med = s[n // 2] if n % 2 else 0.5 * (s[n // 2 - 1] + s[n // 2])
    return {
        "n": n,
        "mean": m,
        "sd": sd,
        "sem": sem,
        "ci95": [m - h, m + h] if n > 1 else [None, None],
        "ci95HalfWidth": h,
        "cvPct": (sd / m * 100.0) if (n > 1 and m) else None,
        "median": med,
        "min": s[0],
        "max": s[-1],
    }


# ---------------------------------------------------------------- OLS y = a + b x
def ols(xs, ys):
    n = len(xs)
    assert n == len(ys) and n >= 3
    xm = sum(xs) / n
    ym = sum(ys) / n
    sxx = sum((x - xm) ** 2 for x in xs)
    sxy = sum((x - xm) * (y - ym) for x, y in zip(xs, ys))
    syy = sum((y - ym) ** 2 for y in ys)
    b = sxy / sxx
    a = ym - b * xm
    resid = [y - (a + b * x) for x, y in zip(xs, ys)]
    sse = sum(r * r for r in resid)
    df = n - 2
    s2 = sse / df
    seb = math.sqrt(s2 / sxx)
    sea = math.sqrt(s2 * (1.0 / n + xm * xm / sxx))
    r2 = 1.0 - sse / syy if syy > 0 else float("nan")
    tb = b / seb if seb > 0 else float("inf")
    tc = tcrit95(df)
    return {
        "n": n,
        "slope": b,
        "slopeSE": seb,
        "slopeCI95": [b - tc * seb, b + tc * seb],
        "slopeT": tb,
        "slopeP": t_sf2(tb, df),
        "intercept": a,
        "interceptSE": sea,
        "interceptCI95": [a - tc * sea, a + tc * sea],
        "r2": r2,
        "df": df,
        "residSD": math.sqrt(s2),
        "xMean": xm,
        "yMean": ym,
    }


def powerlaw(xs, ys):
    """log y = log A + k log x. Returns exponent k with CI and a linearity verdict."""
    lx = [math.log(x) for x in xs]
    ly = [math.log(y) for y in ys]
    f = ols(lx, ly)
    k, se, df = f["slope"], f["slopeSE"], f["df"]
    tc = tcrit95(df)
    lo, hi = k - tc * se, k + tc * se
    t1 = (k - 1.0) / se
    if hi < 1.0:
        verdict = "SUBLINEAR (exponent CI entirely below 1)"
    elif lo > 1.0:
        verdict = "SUPERLINEAR (exponent CI entirely above 1)"
    else:
        verdict = "INDISTINGUISHABLE FROM LINEAR (exponent CI contains 1)"
    return {
        "exponent": k,
        "exponentSE": se,
        "exponentCI95": [lo, hi],
        "coefA": math.exp(f["intercept"]),
        "r2": f["r2"],
        "n": f["n"],
        "tVsLinear": t1,
        "pVsLinear": t_sf2(t1, df),
        "verdict": verdict,
    }


if __name__ == "__main__":
    # sanity: two-sided 95% t critical values against published tables
    for df, want in [(1, 12.706), (2, 4.303), (5, 2.571), (9, 2.262), (10, 2.228),
                     (30, 2.042), (60, 2.000), (98, 1.984), (1000, 1.962)]:
        got = tcrit95(df)
        assert abs(got - want) < 0.002, (df, got, want)
        print(f"t.975(df={df}) = {got:.4f}  (table {want})  OK")
    # sanity: OLS on an exact line
    f = ols([1, 2, 3, 4, 5], [3, 5, 7, 9, 11])
    assert abs(f["slope"] - 2) < 1e-12 and abs(f["intercept"] - 1) < 1e-12 and abs(f["r2"] - 1) < 1e-12
    print("OLS exact-line check OK")
    # sanity: known regression example
    f = ols([1, 2, 3, 4, 5], [2.1, 3.9, 6.2, 7.8, 10.1])
    print("slope", round(f["slope"], 4), "r2", round(f["r2"], 6), "p", f["slopeP"])


# ---------------------------------------------------------------- multiple OLS
def _solve(A, b):
    """Gauss-Jordan with partial pivoting. A is k x k (list of lists), b is length k."""
    k = len(b)
    M = [row[:] + [b[i]] for i, row in enumerate(A)]
    for col in range(k):
        p = max(range(col, k), key=lambda r: abs(M[r][col]))
        if abs(M[p][col]) < 1e-300:
            raise ValueError("singular design matrix")
        M[col], M[p] = M[p], M[col]
        pv = M[col][col]
        M[col] = [v / pv for v in M[col]]
        for r in range(k):
            if r != col and M[r][col] != 0.0:
                f = M[r][col]
                M[r] = [v - f * w for v, w in zip(M[r], M[col])]
    return [M[i][k] for i in range(k)]


def _inv(A):
    k = len(A)
    cols = []
    for j in range(k):
        e = [1.0 if i == j else 0.0 for i in range(k)]
        cols.append(_solve(A, e))
    return [[cols[j][i] for j in range(k)] for i in range(k)]


def mlr(X, y, names=None):
    """OLS y = X beta with X already containing an intercept column if wanted."""
    n, k = len(X), len(X[0])
    assert n == len(y) and n > k
    XtX = [[sum(X[r][i] * X[r][j] for r in range(n)) for j in range(k)] for i in range(k)]
    Xty = [sum(X[r][i] * y[r] for r in range(n)) for i in range(k)]
    beta = _solve(XtX, Xty)
    fit = [sum(X[r][i] * beta[i] for i in range(k)) for r in range(n)]
    resid = [y[r] - fit[r] for r in range(n)]
    sse = sum(e * e for e in resid)
    ym = sum(y) / n
    sst = sum((v - ym) ** 2 for v in y)
    df = n - k
    s2 = sse / df
    inv = _inv(XtX)
    se = [math.sqrt(max(s2 * inv[i][i], 0.0)) for i in range(k)]
    tc = tcrit95(df)
    names = names or [f"x{i}" for i in range(k)]
    coefs = {}
    for i in range(k):
        t = beta[i] / se[i] if se[i] > 0 else float("inf")
        coefs[names[i]] = {"estimate": beta[i], "se": se[i],
                           "ci95": [beta[i] - tc * se[i], beta[i] + tc * se[i]],
                           "t": t, "p": t_sf2(t, df)}
    r2 = 1.0 - sse / sst if sst > 0 else float("nan")
    return {"n": n, "k": k, "df": df, "coefficients": coefs,
            "r2": r2, "adjR2": 1.0 - (1.0 - r2) * (n - 1) / df,
            "residSD": math.sqrt(s2),
            "maxAbsResid": max(abs(e) for e in resid)}
