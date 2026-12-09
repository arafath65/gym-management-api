"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const {parseMemberCheckout, processMemberCheckout} = require("../src/controllers/combinedCheckoutController");

const baseKey = "a0db1b04-a665-4e85-b61e-f6cf3c86e2ae";
const req = () => ({
  gymStaff: {organizationId: 1, branchId: 2, userId: 3, branches: [{id:2}],
    permissions: ["admission_fees.view", "admission_fees.payments.receive",
      "member_billing.payments.receive", "member_program_billing.payments.receive"]},
  params: {memberId: "4"},
  body: {branch_id: 2, currency_code: "LKR", idempotency_key: baseKey,
    items: [{category:"program",target_id:40,amount:"300.00"},
      {category:"membership",target_id:20,amount:"600.00"},
      {category:"admission",target_id:10,amount:"100.00"},
      {category:"membership",target_id:30,amount:"400.00"}],
    payment_methods: [{payment_method:"cash",amount:"1400.00"}]},
});

function fixture(failAt) {
  let registry = null;
  let rows = [];
  let snapshot;
  const calls = [];
  const connection = {
    async beginTransaction() { snapshot = { registry: structuredClone(registry), rows: structuredClone(rows) }; },
    async commit() { calls.push("commit"); },
    async rollback() { ({registry, rows} = snapshot); calls.push("rollback"); },
    release() {},
    async query(sql, args) {
      if (sql.startsWith("SET TRANSACTION")) return [[]];
      if (sql.includes("FROM members")) return [[{id:4}]];
      if (sql.includes("FROM member_combined_payment_operations")) return [registry ? [registry] : []];
      if (sql.includes("INSERT INTO member_combined_payment_operations")) {
        registry = {member_id: args[2], branch_id:args[3], request_hash:args[4], state:args[5]}; return [{affectedRows:1}];
      }
      if (sql.includes("UPDATE member_combined_payment_operations")) {
        registry.state = "committed"; registry.receipt_json = args[0]; return [{affectedRows:1}];
      }
      if (sql.startsWith("SELECT amount, currency_code, status")) {
        return [rows.filter(row => row.id === Number(args[1]) && row.key === args[2])];
      }
      throw new Error("Unexpected query: " + sql);
    },
  };
  function worker(category) {
    return async (_, request, context) => {
      if (category === "admission") {
        assert.equal(context.organizationId, 1);
        assert.equal(context.memberId, 4);
      } else {
        assert.equal(context, undefined, "plan worker must prepare its own payment");
      }
      const target = Number(request.params.membershipId);
      calls.push(category + ":" + target);
      if (target === failAt) throw new Error("Final due rejected");
      const id = rows.length + 1;
      const payment = {id, payment_id:id, invoice_id:target, assignment_id:target,
        organization_id:1, payer_member_id:4, member_id:4, branch_id:2, currency_code:"LKR",
        status:"posted", amount:request.body.amount, payment_number:"P"+id,
        key:request.body.idempotency_key, payment_methods:request.body.payment_methods,
        allocations:[{membership_id:target,allocated_amount:request.body.amount}]};
      rows.push(payment);
      return category === "admission" ? {result:{created:true},payment}
        : {status:201,body:{success:true,idempotent_replay:false,payment,invoice:{id:target,assignment_id:target}}};
    };
  }
  return {calls, rows:()=>rows, registry:()=>registry, options:{enabled:true, admissionReady:true,
    pool:{getConnection:async()=>connection}, audit:async()=>{},
    loadAccount:async()=>({invoice_id:10,invoice_status:"issued",currency_code:"LKR",outstanding_amount:"100.00"}),
    workers:{admission:worker("admission"),membership:worker("membership"),program:worker("program")}}};
}
test("posts four dues in one transaction and replay never posts again",async()=>{
  const f=fixture();
  const result=await processMemberCheckout(req(),f.options);
  assert.equal(result.operation_status,"committed");
  assert.equal(result.total_amount,"1400.00");
  assert.deepEqual(result.components.map(x=>x.category),["admission","membership","membership","program"]);
  assert.equal(new Set(f.rows().map(x=>x.key)).size,4);
  assert.deepEqual(f.calls,["admission:10","membership:20","membership:30","program:40","commit"]);
  assert.equal((await processMemberCheckout(req(),f.options)).idempotent_replay,true);
  assert.equal(f.rows().length,4);
});
test("final component failure rolls back all dues and the operation",async()=>{
  const f=fixture(40);
  await assert.rejects(processMemberCheckout(req(),f.options),/Final due rejected/);
  assert.equal(f.rows().length,0); assert.equal(f.registry(),null);
  assert.equal(f.calls.at(-1),"rollback");
});
test("checking and cancelling an unposted request cannot post money",async()=>{
  const f=fixture();
  assert.equal((await processMemberCheckout(req(),{...f.options,action:"check"})).operation_status,"unresolved");
  assert.equal((await processMemberCheckout(req(),{...f.options,action:"cancel"})).operation_status,"cancelled");
  assert.equal((await processMemberCheckout(req(),f.options)).operation_status,"cancelled");
  assert.equal(f.rows().length,0);
});
test("rejects duplicate targets and unauthorized categories",()=>{
  const duplicate=req(); duplicate.body.items.push(duplicate.body.items[1]);
  assert.throws(()=>parseMemberCheckout(duplicate),/only once/);
  const denied=req(); denied.gymStaff.permissions.pop();
  assert.throws(()=>parseMemberCheckout(denied),/permission/);
});
test("does not skip an outstanding admission fee when collecting plans",async()=>{
  const f=fixture();
  const input=req(); input.body.items = input.body.items.filter(item => item.category !== "admission"); input.body.payment_methods[0].amount="1300.00";
  await assert.rejects(processMemberCheckout(input,f.options),{code:"COMBINED_ADMISSION_BALANCE_CHANGED"});
  assert.equal(f.rows().length,0);
});

test("admission-only checkout cannot create a partial receipt or operation", async () => {
  const f = fixture();
  const input = req();
  input.body.items = [{ category: "admission", target_id: 10, amount: "50.00" }];
  input.body.payment_methods[0].amount = "50.00";
  await assert.rejects(processMemberCheckout(input, f.options), { code: "ADMISSION_PARTIAL_PAYMENT_DISABLED" });
  assert.equal(f.rows().length, 0);
  assert.equal(f.registry(), null);
  assert.deepEqual(f.calls, ["rollback"]);
});

for (const [category, target] of [["membership",20],["program",40]]) {
  test("real " + category + " worker receives prepared context for its initial database lock", async () => {
    const f = fixture();
    const input = req();
    input.body.items = input.body.items.filter(row => row.category === category && row.target_id === target);
    input.body.payment_methods[0].amount = input.body.items[0].amount;
    const connection = await f.options.pool.getConnection();
    const query = connection.query.bind(connection);
    let sawWorker = false;
    const stop = new Error("stop at first payment lock; no database connected");
    connection.query = async (sql,args) => {
      if (/WHERE/.test(sql) && new RegExp(category === "membership" ? "FROM member_memberships" : "FROM member_program_assignments").test(sql)) {
        assert.ok(args.map(Number).includes(1));
        assert.ok(args.map(Number).includes(target));
        sawWorker = true;
        throw stop;
      }
      return query(sql,args);
    };
    const options = {...f.options, admissionReady:false};
    delete options.workers;
    await assert.rejects(processMemberCheckout(input,options), err => err === stop);
    assert.equal(sawWorker,true);
    assert.equal(f.registry(),null);
    assert.deepEqual(f.calls,["rollback"]);
  });
}
