"""Resolve turn-local graph navigation against the cited rows and pages, without a model call."""

import re
from collections import defaultdict

MARKER = re.compile(r"\[\[([Gg]\d{1,8})\|([^\[\]|\r\n]+)(?:\|([^\[\]\r\n]*))?\]\]")


def supports(target, citation):
    # The entire cited excerpt must belong to this target. A range spanning
    # several transactions cannot identify one of them by overlap alone.
    return any(s["id"] == citation["id"] and s["start"] <= citation["start"]
               and citation["end"] <= s["end"] for s in target["support"])


def bind_links(text, available, checked, audit):
    """Only navigate to retrieved items. Never create edges from prose."""
    used = {}
    uncertain = set()
    labels = defaultdict(list)
    for ref, target in available.items():
        labels[target["kind"], target["label"].casefold()].append(ref)

    def link(ref, phrase):
        item = available[ref]
        used[ref] = {k: v for k, v in item.items() if k != "support"}
        return f"[{phrase}](#{ref})"

    def reject(ref, reason):
        audit.append({"ref": ref, "reason": reason})

    def paragraph(block):
        def replace(match):
            ref, phrase = match[1].upper(), match[2].strip()
            evidence = (match[3] or "").strip().upper()
            if not re.fullmatch(r"E[1-9][0-9]{0,3}", evidence) or int(evidence[1:]) > len(checked):
                reject(ref, "invalid-evidence-ref" if evidence else "missing-evidence-ref")
                return phrase
            source = checked[int(evidence[1:]) - 1]
            audit.append({"ref": ref, "evidence": evidence, "id": source["id"],
                          "start": source["start"], "end": source["end"]})
            # The normal citation renderer turns the validated E handle into a
            # location button, including when graph navigation is withheld.
            citation = f" [[{evidence}]]"
            result = resolve(match, ref, phrase, source)
            return result + citation

        def resolve(match, ref, phrase, source):
            item = available.get(ref)
            if not item:
                reject(ref, "unknown-reference")
                return phrase
            relation = item["kind"] == "relationship"
            if not relation and item["label"].casefold() != phrase.casefold():
                reject(ref, "label-mismatch")
                return phrase
            candidates = labels[item["kind"], item["label"].casefold()]
            choices = [r for r in candidates if supports(available[r], source)]
            if not relation and len(candidates) > 1:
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

        return MARKER.sub(replace, block)

    body = "\n\n".join(paragraph(p) for p in text.split("\n\n"))
    if uncertain and not re.search(r"\b(?:unresolved|namesakes|matching name alone|separate graph entries)\b", body, re.I):
        names = ", ".join(sorted(uncertain))
        body += ("\n\n**Identity check.** The graph has separate entries for " + names +
                 ". A shared name alone does not establish that the records refer to the same entity.")
    audit.append({"linked": list(used), "unused": [r for r in available if r not in used]})
    return body, used


def edge_label(edge):
    return " → ".join((edge["from"], edge["label"], edge["to"])).replace("[", "(").replace("]", ")")

# Resolve navigation from validated citations after ordinary evidence rendering.
# Only registered citation tokens locate groups in the answer. The join uses file
# IDs and original coordinates, never filename words or the order of mentions.
LOCATION = re.compile(r"(?:rows?|pages?|lines?)\s+(\d+(?:\s*(?:,|–|-)\s*\d+)*)", re.I)
PROTECTED = re.compile(r"`[^`]*`|!?\[[^\]\n]*\]\([^)\n]*\)|https?://\S+")


def cited_ranges(citation):
    start, end = citation["start"], citation["end"]
    locator = citation.get("location")
    match = LOCATION.fullmatch(locator or "")
    if not match:
        return [(start, end)] if start == end else []
    spans = []
    for segment in match[1].split(","):
        numbers = [int(x) for x in re.split("[–-]", segment)]
        if not start <= numbers[0] <= numbers[-1] <= end:
            return []
        spans.append((numbers[0], numbers[-1]))
    return spans


def answer_link_count(body, links, case_id):
    """Count visible graph anchors, including repeated mentions of the same item."""
    if not links:
        return 0
    total = 0
    for code, line in prose_lines(body):
        if code:
            continue
        for token in PROTECTED.finditer(line):
            match = re.fullmatch(r"\[([^\]]+)\]\(#(G[1-9]\d*)\)", token[0])
            if not match:
                continue
            label, handle = match.groups()
            target = links.get(handle)
            if not target or target.get("caseId") != case_id:
                continue
            if label.lower() == target["label"].lower() or (
                    target.get("from") and target.get("to") and label == edge_label(target)):
                total += 1
    return total


def prose_lines(text):
    fence = None
    for line in text.split("\n"):
        boundary = re.match(r"^\s*(```+|~~~+)", line)
        if boundary:
            if not fence:
                fence = boundary[1]
            elif boundary[1].startswith(fence):
                fence = None
        yield bool(fence or boundary), line


def hide_saved_link_labels(text, links):
    """Remove generated version 1/2 suffixes on display only, preserving Markdown breaks."""
    def clean(match):
        item = links.get(match[2])
        if not item:
            return match[0]
        filename, separator, location = item.get("context", "").rpartition(" · ")
        context = location if item["kind"] == "relationship" or not separator else filename
        tail = match[3]
        if not context or not tail.startswith(context):
            return match[0]
        rest = tail[len(context):]
        if not rest.strip():
            return match[1] + rest
        # Version 1 sometimes continued the next sentence on the location line.
        if rest.startswith(" "):
            return match[1] + "  \n" + rest.lstrip()
        return match[0]

    return re.sub(r"(?m)^(\[[^\]\n]+\]\(#(G\d+)\)) · ([^\n]+)", clean, text)


def evidence_navigation(text, citations, offered, existing, audit):
    """Decorate a rendered reply. Leave the model history and all source links intact."""
    if not citations or not offered or not text:
        return text, existing
    tokens = defaultdict(dict)
    for citation in citations:
        name, loc = citation["name"], citation.get("location")
        # Overlapping reads can display the same original row. Keep distinct
        # file IDs and unresolved ranges ambiguous even when the prose matches.
        identity = (citation["id"], tuple(cited_ranges(citation)) or (citation["start"], citation["end"]))
        tokens["(" + name + (", " + loc if loc else "") + ")"][identity] = citation
        if loc:
            tokens[name + " (" + loc + ")"][identity] = citation
    pattern = re.compile("|".join(re.escape(t) for t in sorted(tokens, key=len, reverse=True)))
    used = dict(existing)
    seen = {item["id"] for item in used.values()}
    names = defaultdict(set)
    for item in offered.values():
        if item["kind"] == "entity":
            names[item["label"].casefold()].add(item["id"])

    def register(ref, item, source):
        context = source["name"]
        if source.get("location"):
            context += " · " + source["location"]
        used[ref] = {k: v for k, v in item.items() if k != "support"}
        used[ref]["context"] = context
        seen.add(item["id"])
        audit.append({"ref": ref, "reason": "citation-navigation", "id": source["id"],
                      "location": source.get("location")})

    def decorate(claim, group, refs, continues):
        plain = re.sub(r"\[([^\]]+)\]\(#G\d+\)", r"\1", claim)
        folded = plain.casefold()
        choices = defaultdict(list)
        edges = []
        for ref, item in offered.items():
            if item["id"] in seen or item["kind"] not in ("entity", "relationship"):
                continue
            support = next((c for c in refs if any(
                supports(item, {**c, "start": first, "end": last}) for first, last in cited_ranges(c)
            )), None)
            if not support:
                continue
            label = item["label"].casefold()
            if item["kind"] == "entity":
                if label and label in folded:
                    choices[label].append((ref, item, support))
            elif item.get("from") and item.get("to") and not item.get("inferred"):
                # These are navigation links to the cited record, not new assertions in prose.
                endpoints = (item["from"].casefold(), item["to"].casefold())
                if (all(name and name in folded for name in endpoints) or
                        (label == "paid" and re.search(r"\b(?:paid|payments?|payables)\b", plain, re.I))):
                    edges.append((ref, item, support))

        extras = []
        inline = {}
        for label, matches in choices.items():
            if len(matches) == 1 and (len(names[label]) == 1 or len(refs) == 1):
                inline[label] = matches[0]
            else:
                # Same-name records in a grouped citation stay separate. Do not
                # decide which mention owns which row.
                for ref, item, source in matches:
                    support_count = sum(any(supports(other, {**source, "start": first, "end": last})
                                            for first, last in cited_ranges(source)) for _, other, _ in matches)
                    if support_count == 1:
                        extras.append((ref, item, source, item["label"]))
        if inline:
            labels = "|".join(re.escape(label) for label in sorted(inline, key=len, reverse=True))
            matcher = re.compile(r"(?<!\w)(?:" + labels + r")(?!\w)", re.I)

            def annotate(match):
                candidate = inline.get(match[0].casefold())
                if not candidate:
                    return match[0]
                ref, item, source = candidate
                if item["id"] in seen:
                    return match[0]
                register(ref, item, source)
                return f"[{match[0]}](#{ref})"

            claim = "".join(part if i % 2 else matcher.sub(annotate, part)
                            for i, part in enumerate(re.split("(" + PROTECTED.pattern + ")", claim)))
        for ref, edge, source in edges:
            if edge["id"] not in seen:
                extras.append((ref, edge, source, edge_label(edge)))
        buttons = []
        for ref, item, source, label in extras:
            if item["id"] in seen:
                continue
            if not re.search(r"[\[\]\r\n]", label):
                register(ref, item, source)
                buttons.append(f"[{label}](#{ref})")
        if buttons:
            group += "  \n" + "  \n".join(buttons)
            if continues:
                group += "  \n"
        return claim + group

    def line_links(line):
        parts = []
        cursor = 0
        matches = list(pattern.finditer(line))
        for i, match in enumerate(matches):
            if match.start() < cursor:
                continue
            j = i
            while j + 1 < len(matches) and not line[matches[j].end():matches[j + 1].start()].strip(" \t,;"):
                j += 1
            scope = [next(iter(tokens[m[0]].values())) for m in matches[i:j + 1] if len(tokens[m[0]]) == 1]
            end = matches[j].end()
            # Keep sentence punctuation with the file citations, before the graph buttons.
            while end < len(line) and line[end] in ".!?;,:":
                end += 1
            parts.append(decorate(line[cursor:match.start()], line[match.start():end], scope,
                                  bool(line[end:].strip())))
            cursor = end
            if parts[-1].endswith("\n"):
                while cursor < len(line) and line[cursor] in " \t":
                    cursor += 1
        return "".join(parts) + line[cursor:]

    # Keep code examples literal.
    body = "\n".join(line_links(line) if not in_code else line
                     for in_code, line in prose_lines(text))
    if len(used) > len(existing):
        audit.append({"linked": list(used), "unused": [ref for ref in offered if ref not in used]})
    return body, used
