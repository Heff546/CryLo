// Copyright (c) 2026, The CryLo Project
//
// All rights reserved.

#include "gtest/gtest.h"
#include "rpc/proxy_work_budget.h"

TEST(proxy_work_budget, exact_forty_kilohash_window)
{
  cryptonote::proxy_work_budget_manager manager{100};
  const auto first = manager.issue("install-a", "template-a", 1000, 30000);
  ASSERT_TRUE(first.issued);
  EXPECT_EQ(first.nonce_start, 100u);
  EXPECT_EQ(first.nonce_count, 1200000u);
  EXPECT_EQ(first.expires_at_ms, 31000u);

  const auto blocked = manager.issue("install-a", "template-b", 1000, 30000);
  EXPECT_FALSE(blocked.issued);
  EXPECT_EQ(blocked.retry_after_ms, 30000u);

  const auto refilled = manager.issue("install-a", "template-b", 31000, 30000);
  EXPECT_TRUE(refilled.issued);
  EXPECT_EQ(refilled.nonce_count, 1200000u);
}

TEST(proxy_work_budget, reconnect_does_not_reset_capacity)
{
  cryptonote::proxy_work_budget_manager manager;
  ASSERT_TRUE(manager.issue("same-installation", "one", 5000, 30000).issued);
  const auto reconnect = manager.issue("same-installation", "two", 5000, 30000);
  EXPECT_FALSE(reconnect.issued);
}

TEST(proxy_work_budget, validates_binding_range_expiry_and_replay)
{
  cryptonote::proxy_work_budget_manager manager{0xfffffff0u};
  const auto issued = manager.issue("install-a", "template-a", 100, 1000);
  ASSERT_TRUE(issued.issued);
  ASSERT_EQ(issued.nonce_count, 40000u);

  EXPECT_FALSE(manager.consume(issued.budget_id, "install-b", "template-a", issued.nonce_start, 200));
  EXPECT_FALSE(manager.consume(issued.budget_id, "install-a", "template-b", issued.nonce_start, 200));
  EXPECT_FALSE(manager.consume(issued.budget_id, "install-a", "template-a", issued.nonce_start - 1, 200));
  EXPECT_FALSE(manager.consume(issued.budget_id, "install-a", "template-a", issued.nonce_start + issued.nonce_count, 200));
  EXPECT_FALSE(manager.consume(issued.budget_id, "install-a", "template-a", issued.nonce_start, 1101));

  const auto valid = manager.issue("install-c", "template-c", 2000, 1000);
  ASSERT_TRUE(valid.issued);
  EXPECT_TRUE(manager.consume(valid.budget_id, "install-c", "template-c", valid.nonce_start, 2001));
  EXPECT_FALSE(manager.consume(valid.budget_id, "install-c", "template-c", valid.nonce_start, 2002));
}

TEST(proxy_work_budget, rejects_invalid_requests)
{
  cryptonote::proxy_work_budget_manager manager;
  EXPECT_FALSE(manager.issue("", "template", 0, 1000).issued);
  EXPECT_FALSE(manager.issue("install", "", 0, 1000).issued);
  EXPECT_FALSE(manager.issue("install", "template", 0, 0).issued);
  EXPECT_FALSE(manager.issue("install", "template", 0, 30001).issued);
}
