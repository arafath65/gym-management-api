'use strict';
const {readFileSync}=require('node:fs');
const vm=require('node:vm');
const assert=require('node:assert/strict');
const {test}=require('node:test');
const src=readFileSync(require.resolve('../src/controllers/memberAttendanceController'),'utf8');

function mock(status='open') {
  const queries=[];
  let writes=0;
  let commits=0;
  const connection={
    beginTransaction:async()=>{},
    query:async(sql,params)=>{
      queries.push({sql,params});
      if(sql.includes('CURRENT_DATE'))return [[{today:'2026-12-09'}]];
      if(sql.includes('FROM members member')) return [[{member_id:7,member_code:'M7',full_name:'Member',membership_id:null,checked_in_today:1,attendance_status:'open'}]];
      if(sql.includes('FROM members'))return [[{id:7,member_code:'M7',full_name:'Member',status:'inactive'}]];
      if(sql.includes('SET checked_out_at')){writes++;return [{affectedRows:1}];}
      if(sql.includes('DATE_FORMAT(checked_in_at'))return [[{checked_in_at:'2026-12-09 08:00:00',checked_out_at:'2026-12-09 09:00:00'}]];
      if(sql.includes('FROM member_attendance'))return [[{id:32,branch_id:5,attendance_status:status}]];
      throw Error('Unexpected query');
    },
    commit:async()=>{commits++;},rollback:async()=>{},release:()=>{}
  };
  const module={exports:{}};
  vm.runInNewContext(src,{
    require:(p)=>{
      if(p==='../config/db') return {getConnection:async()=>connection,query:connection.query};
      if(p==='../services/gymAuditService') return {writeAuditLog:async()=>{},buildMemberAuditMetadata:()=>({})};
      if(p==='./memberMembershipInvoiceController') return {};
      throw Error('Unexpected module');
    },module,console,
  });
  const req={gymStaff:{organizationId:4,branchId:6,userId:9},body:{member_id:7},query:{q:'M7'}};
  const res={code:200,status(code){this.code=code;return this;},json(data){this.data=data;return this;}};
  return {api:module.exports,req,res,queries,writes:()=>writes,commits:()=>commits};
}

test('authorized staff close a deactivated member open visit at their actual active branch',async()=>{
  const m=mock();
  await m.api.checkOutMember(m.req,m.res);
  assert.equal(m.res.code,200);
  assert.equal(m.res.data.attendance.check_out_branch_id,6);
  assert.equal(m.commits(),1);
  const update=m.queries.find(({sql})=>sql.includes('SET checked_out_at'));
  assert.equal(JSON.stringify(update.params),JSON.stringify([9,6,4,32]));
});
test('non-open records and requests missing branch context cannot be mutated',async()=>{
  const legacy=mock('legacy_untracked');
  await legacy.api.checkOutMember(legacy.req,legacy.res);
  assert.equal(legacy.res.code,409);
  assert.equal(legacy.writes(),0);
  const noBranch=mock();
  noBranch.req.gymStaff.branchId=undefined;
  await noBranch.api.checkOutMember(noBranch.req,noBranch.res);
  assert.equal(noBranch.res.code,401);
  assert.equal(noBranch.queries.length,0);
});
test('search still requires active eligible membership except to locate an open visit',async()=>{
  const m=mock();
  await m.api.searchAttendanceMembers(m.req,m.res);
  assert.equal(m.res.code,200);
  assert.equal(m.res.data.members[0].membership_id,null);
  const {sql,params}=m.queries.find(({sql})=>sql.includes('FROM members member'));
  assert.match(sql,/member.status = 'active' AND membership.id IS NOT NULL/);
  assert.match(sql,/today_attendance.attendance_status = 'open' AND today_attendance.checked_out_at IS NULL/);
  assert.equal(params[3],4);
});
