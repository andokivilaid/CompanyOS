#!/usr/bin/env python3
"""Regression test: Drata's SNS subscription inspection covers every regional topic.

Drata test 115 (DCF-86) verifies each alarm topic carries a subscription by
assuming `DrataAutopilotRole` and reading its subscriptions. The role's inline
policy `DrataSNSSubscriptionInspection` lives in the compliance-monitoring root
as `data.aws_iam_policy_document.drata_sns_inspection`. On 2026-12-24 the six
eu-central-1 capture-store queue alarms failed because the policy allowed the
reads only on the us-east-2 and eu-west-2 `kortix-compliance-alerts` topics,
not on eu-central-1's `aws_sns_topic.euc1_alerts`. These tests keep every
regional compliance alert topic in the root named by that policy.
"""

import pathlib
import re
import unittest

from _hcl import block, resource_body


STACK = pathlib.Path(__file__).resolve().parents[2] / "terraform/compliance-monitoring"
MONITORING = (STACK / "monitoring.tf").read_text()
POLICY_HEADER = 'data "aws_iam_policy_document" "drata_sns_inspection" {'
READ_SID = "ReadAlertTopicSubscriptions"
READ_ACTIONS = {
    "sns:GetTopicAttributes",
    "sns:GetSubscriptionAttributes",
    "sns:ListSubscriptions",
    "sns:ListSubscriptionsByTopic",
    "sns:ListTopics",
}


def _statement(document: str, sid: str) -> str:
    start = document.index(f'sid = "{sid}"')
    header = document.rindex("statement {", 0, start)
    return block(document[header:], "statement {")


def _alert_topic_arns() -> set[str]:
    """ARN references of every kortix-compliance-alerts topic in the root."""
    arns: set[str] = set()
    for path in sorted(STACK.glob("*.tf")):
        source = path.read_text()
        for kind in ("resource", "data"):
            for match in re.finditer(
                rf'{kind}\s+"aws_sns_topic"\s+"(\w+)"\s*\{{', source
            ):
                topic = block(source, match.group(0))
                if re.search(r'^\s*name\s*=\s*"kortix-compliance-alerts"\s*$', topic, re.M):
                    prefix = "data." if kind == "data" else ""
                    arns.add(f"{prefix}aws_sns_topic.{match.group(1)}.arn")
    return arns


class DrataSnsInspectionPolicyTests(unittest.TestCase):
    def test_every_regional_compliance_alert_topic_is_inspected(self):
        topics = _alert_topic_arns()
        self.assertEqual(
            topics,
            {
                "aws_sns_topic.use2_alerts.arn",
                "data.aws_sns_topic.euw2_alerts.arn",
                "aws_sns_topic.euc1_alerts.arn",
            },
            "compliance-monitoring lost or added a regional kortix-compliance-alerts topic",
        )
        statement = _statement(block(MONITORING, POLICY_HEADER), READ_SID)
        for arn in sorted(topics):
            with self.subTest(arn=arn):
                self.assertIn(
                    arn,
                    statement,
                    f"{READ_SID} does not allow Drata to inspect {arn}",
                )

    def test_read_statement_grants_only_the_read_actions_on_those_topics(self):
        statement = _statement(block(MONITORING, POLICY_HEADER), READ_SID)
        actions = set(
            re.findall(
                r'"([^"]+)"',
                re.search(r"actions\s*=\s*\[(.*?)\]", statement, re.S).group(1),
            )
        )
        self.assertEqual(actions, READ_ACTIONS)
        resources = re.search(
            r"resources\s*=\s*\[(.*?)\]", statement, re.S
        ).group(1)
        self.assertNotIn('"*"', resources)

    def test_policy_is_attached_to_the_drata_role(self):
        body = resource_body(MONITORING, "aws_iam_role_policy", "drata_sns_inspection")
        self.assertRegex(body, r'\bname\s*=\s*"DrataSNSSubscriptionInspection"')
        self.assertRegex(body, r'\brole\s*=\s*"DrataAutopilotRole"')
        self.assertRegex(
            body,
            r"\bpolicy\s*=\s*data\.aws_iam_policy_document\.drata_sns_inspection\.json",
        )


if __name__ == "__main__":
    unittest.main()
