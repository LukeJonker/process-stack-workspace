import pytest

from tagnet.config import Config
from tagnet.tagger import Tagger, TaggerError, _rank_normalize


class FakeOllama:
    """Serves queued chat responses; embed unused here."""
    def __init__(self, responses):
        self.responses = list(responses)
        self.calls = 0

    def chat_json(self, system, user, temperature=0.2):
        self.calls += 1
        if not self.responses:
            raise AssertionError("no more queued responses")
        return self.responses.pop(0)

    def embed(self, text):
        return None


def make_tagger(responses, **cfg_kw):
    return Tagger(Config(**cfg_kw), FakeOllama(responses))


def test_parses_plain_json():
    t = make_tagger(['{"literal":[{"tag":"Funeral","score":0.9}],"abstract":[],"feeling":[]}'],
                    rank_normalize_scores=False)
    raw = t.tag("x")
    assert raw["literal"] == [{"tag": "funeral", "score": 0.9}]


def test_parses_fenced_json():
    t = make_tagger(['```json\n{"literal":[{"tag":"python","score":0.8}],"abstract":[],"feeling":[]}\n```'],
                    rank_normalize_scores=False)
    raw = t.tag("x")
    assert raw["literal"][0]["tag"] == "python"


def test_retries_on_malformed_then_succeeds():
    fake = FakeOllama(["not json at all",
                       '{"literal":[{"tag":"a","score":1}],"abstract":[],"feeling":[]}'])
    t = Tagger(Config(rank_normalize_scores=False), fake)
    raw = t.tag("x")
    assert raw["literal"][0]["tag"] == "a"
    assert fake.calls == 2


def test_gives_up_after_retries():
    t = make_tagger(["nope", "still nope", "nope again"])
    with pytest.raises(TaggerError):
        t.tag("x")


def test_dedupes_and_clamps_scores():
    resp = ('{"literal":[{"tag":"A","score":5},{"tag":"a","score":0.3},'
            '{"tag":"b","score":-2}],"abstract":[],"feeling":[]}')
    t = make_tagger([resp], rank_normalize_scores=False)
    raw = t.tag("x")
    lit = {d["tag"]: d["score"] for d in raw["literal"]}
    assert lit["a"] == 1.0          # 5 clamped to 1.0, max over dup 0.3
    assert lit["b"] == 0.05         # -2 clamped up to floor 0.05


def test_string_form_tags_and_empty_channels():
    resp = '{"literal":["python","algorithm"],"abstract":[],"feeling":[]}'
    t = make_tagger([resp], rank_normalize_scores=False)
    raw = t.tag("x")
    assert {d["tag"] for d in raw["literal"]} == {"python", "algorithm"}
    assert raw["feeling"] == []


def test_rank_normalize_respaces_scores():
    items = [{"tag": "a", "score": 0.91}, {"tag": "b", "score": 0.9},
             {"tag": "c", "score": 0.88}]
    out = _rank_normalize(items)
    scores = [o["score"] for o in out]
    assert scores[0] == 1.0
    assert scores[1] == pytest.approx(2 / 3, abs=1e-3)
    assert scores[2] == pytest.approx(1 / 3, abs=1e-3)
