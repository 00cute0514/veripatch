import json
import sys
from fi.evals import evaluate


def match(output, expected):
    result = evaluate("equals", engine="local", output=json.dumps(output),
                      expected_response=json.dumps(expected))
    if result.status != "completed" or result.score is None:
        raise ValueError("Future AGI local evaluator did not return a score")
    return result.score


def score(row):
    return {metric: match(*pair) for metric, pair in row.items()}


print(json.dumps([score(row) for row in json.load(sys.stdin)]))
