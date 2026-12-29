"""Resolve turn-local graph navigation against the cited rows and pages, without a model call."""

import re
from collections import defaultdict

MARKER = re.compile(r"\[\[([Gg]\d{1,8})\|([^\[\]\r\n]+)\]\]")
MONEY = re.compile(r"\$(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d\d)?(?![\d.]|\s*(?:million|billion)\b)", re.I)


def overlaps(source, citation):
    return (source["id"] == citation["id"] and source["start"] <= citation["end"]
            and citation["start"] <= source["end"])


def source_words(name):
    return set(re.findall(r"[^\W_]{4,}", name.rsplit(".", 1)[0].casefold()))


def amount(match):
    return match[0].replace(",", "").removesuffix(".00")


def bind_links(text, available, citations, audit):
    """Only navigate to retrieved items. Never create edges from prose."""
    used = {}
    uncertain = set()
    labels = defaultdict(list)
    for ref, target in available.items():
        labels[target["kind"], target["label"].casefold()].append(ref)

    def link(ref, phrase):
        item = available[ref]
        used[ref] = {k: v for k, v in item.items() if k not in ("supportText", "support")}
        return f"[{phrase}](#{ref})"

    def reject(ref, reason):
        audit.append({"ref": ref, "reason": reason})

    def paragraph(block):
        # Only trust rendered evidence locations registered by the citation validator.
        evidence = []
        for c in citations:
            locator = c["location"]
            token = "(" + c["name"] + (", " + locator if locator else "") + ")"
            if token not in block and not (locator and c["name"] + " (" + locator + ")" in block):
                continue
            numbers = [int(v) for v in re.findall(r"\d{1,9}", locator or "")]
            if numbers and all(c["start"] <= v <= c["end"] for v in numbers):
                c = {**c, "start": min(numbers), "end": max(numbers)}
            evidence.append(c)

        def supported(ref, scope):
            return any(overlaps(s, c) for s in available[ref]["support"] for c in scope)

        def replace(match):
            ref, phrase = match[1].upper(), match[2].strip()
            item = available.get(ref)
            if not item:
                reject(ref, "unknown-reference")
                return phrase
            relation = item["kind"] == "relationship"
            if not relation and item["label"].casefold() != phrase.casefold():
                reject(ref, "label-mismatch")
                return phrase
            candidates = labels[item["kind"], item["label"].casefold()]
            scope = evidence
            if scope:
                # Answers can group several citations at the paragraph end. Narrow by
                # the nearest clause's explicit source context, never by company name.
                before = re.split(r"[.!?;]\s+|,\s+(?:and|but)\s+", block[:match.start()])[-1]
                after = re.split(r"[.!?;]\s+|,\s+(?:and|but)\s+", block[match.end():])[0]
                # A location such as "Depot 12" is not a filename cue for a lease.
                clause = re.sub(r"\b\w+\s+\d+\b", "", before + " " + after)
                words = set(re.findall(r"[^\W_]{4,}", clause.casefold()))
                words.difference_update({"records", "record", "report", "export", "extract", "data", "file"})
                local = [c for c in scope if source_words(c["name"]) & words]
                if local:
                    scope = local
                # If inline citations differ within the block, the adjacent one takes priority.
                trailing = block[match.end():]
                immediate = [c for c in evidence if trailing.lstrip().startswith(
                    "(" + c["name"] + (", " + c["location"] if c["location"] else "") + ")")]
                if immediate:
                    scope = immediate
            choices = [r for r in candidates if supported(r, scope)]
            if relation and item["label"].casefold() == "paid":
                values = {amount(m) for m in MONEY.finditer(block)}
                if values:
                    choices = [r for r in choices if any(
                        amount(m) in values for line in available[r].get("supportText", []) for m in MONEY.finditer(line)
                    )]
            if not relation and sum(supported(r, evidence) for r in candidates) > 1:
                uncertain.add(item["label"])
            if len(choices) != 1:
                reject(ref, "ambiguous-support" if choices else "missing-support")
                return phrase
            chosen = choices[0]
            if relation:
                edge = available[chosen]
                if (edge["source"], edge["target"]) != (item["source"], item["target"]):
                    reject(ref, "different-endpoints")
                    return phrase
                if edge.get("from") and edge.get("to"):
                    # Reject an explicit reversal even if the row and the verb look plausible.
                    left = MARKER.sub(lambda m: m[2], block[:match.start()]).casefold().strip()
                    right = MARKER.sub(lambda m: m[2], block[match.end():]).casefold().strip()
                    if (edge["from"] != edge["to"] and left.endswith(edge["to"].casefold())
                            and right.startswith(edge["from"].casefold())):
                        reject(ref, "reversed-direction")
                        return phrase
                if phrase.casefold() != edge["label"].casefold():
                    if not edge.get("from") or not edge.get("to"):
                        reject(ref, "unknown-direction")
                        return phrase
                    audit.append({"ref": ref, "reason": "linked-paraphrase", "replacement": chosen})
                    return phrase + " " + link(chosen, edge_label(edge))
            if chosen != ref:
                audit.append({"ref": ref, "reason": "different-evidence", "replacement": chosen})
            return link(chosen, phrase)

        rendered = MARKER.sub(replace, block)
        # A payment amount is a discriminator for parallel edges, never a substitute
        # for the cited transaction and directed parties.
        additions = []
        for match in MONEY.finditer(block):
            value = amount(match)
            edges = [r for r, t in available.items()
                     if t["kind"] == "relationship" and t["label"].casefold() == "paid"
                     and not t.get("inferred") and supported(r, evidence)
                     and any(value == amount(m) for line in t.get("supportText", []) for m in MONEY.finditer(line))]
            if len(edges) != 1:
                if edges:
                    audit.append({"reason": "ambiguous-payment", "refs": edges})
                continue
            ref = edges[0]
            edge = available[ref]
            if f"](#{ref})" in rendered:
                continue
            if not payment_context(block, match, edge):
                reject(ref, "unverified-direction")
                continue
            additions.append(link(ref, edge_label(edge) + " · " + match[0]))
            audit.append({"ref": ref, "reason": "linked-by-payment-record"})
        if additions:
            rendered += "\n\n" + " · ".join(dict.fromkeys(additions))
        return rendered

    body = "\n\n".join(paragraph(p) for p in text.split("\n\n"))
    if uncertain and not re.search(r"\b(?:unresolved|namesakes|matching name alone|separate graph entries)\b", body, re.I):
        names = ", ".join(sorted(uncertain))
        body += ("\n\n**Identity check.** The graph has separate entries for " + names +
                 ". A shared name alone does not establish that the records refer to the same entity.")
    audit.append({"linked": list(used), "unused": [r for r in available if r not in used]})
    return body, used


def edge_label(edge):
    return " → ".join((edge["from"], edge["label"], edge["to"])).replace("[", "(").replace("]", ")")


def payment_context(block, match, edge):
    if not edge.get("from") or not edge.get("to"):
        return False

    def party(label):
        # Allow omission of a trailing business suffix, never a first-word-only guess.
        words = label.casefold().split()
        if len(words) > 1 and words[-1] in {"services", "commerce", "ltd", "llc", "inc", "group", "corp"}:
            words.pop()
        return r"\b" + re.escape(" ".join(words)) + r"\b"

    payer, payee = party(edge["from"]), party(edge["to"])
    if payer == payee:
        return False
    plain = MARKER.sub(lambda m: m[2], block).replace("**", "").casefold()
    # Bind coordinated amounts to the same explicit payer and payee only within
    # the same sentence or a directly continued record description.
    raw = block[:match.start()]
    before = MARKER.sub(lambda m: m[2], raw).replace("**", "").casefold()
    after = plain[len(before) + len(match[0]):]
    prefix = re.split(r"\n|[.;]\s+", before)[-1]
    suffix = re.split(r"\n|[.;]\s+|\$", after)[0]
    description = re.split(r",\s+(?:reference|ref|on)\b", suffix)[0]
    if re.search(r"\b(?:not|never|unpaid|denied|from|allegedly|proposed|reversed|refund)\b", prefix + " " + description):
        return False
    if re.search(payee + r".*\bpaid\b", prefix) or re.search(r"\bto\s+" + payer, suffix):
        return False
    if re.search(r"\bpayment\s+by\s+" + payer + r".*?\bto\s+" + payee, suffix):
        return True
    if not re.search(payer, prefix):
        if not re.search(r"[.;]\s+", before) or not re.match(r"\s*it also records\b", prefix):
            return False
        prefix = re.split(r"\n|[.;]\s+", before)[-2] + " " + prefix
    if not re.search(payer + r"(?:['’]s)?\s+(?:payables|paid|payments?|records?)\b", prefix):
        return False
    if re.search(r"\bto\s+" + payee, suffix):
        return True
    return bool(re.search(r"\bto\s+" + payee + r"[^;]*\band (?:an? )?$", prefix)
                and re.search(r"\bpayment\b", suffix))
