const {test,before,after}=require('node:test');
const assert=require('node:assert/strict');
const h=require('./helpers/harness');
process.env.GOOGLE_SHEET_ID='local-sheet-test';delete process.env.GCS_BACKUP_BUCKET;
let calls=[],fail=false;
const {google}=require('googleapis');
google.sheets=()=>({spreadsheets:{
 get:async()=>({data:{sheets:[{properties:{sheetId:1,title:'記帳備份',gridProperties:{rowCount:1000}}}]}}),
 values:{clear:async()=>{throw Error('separate clear forbidden');},update:async()=>{throw Error('separate update forbidden');}},
 batchUpdate:async args=>{calls.push(args);if(fail)throw Error('simulated unavailable');return {data:{}};}
}});
const backup=require('../server/services/sheetsBackup');
const {getFirestore}=require('../server/firestore');
before(async()=>{await h.clearEmulator();});
after(async()=>{await require('../server/db').terminateFirestore();await h.testFirestore.terminate();});
const snapshot={snapshot_seq:1,accounts:[{id:1,name:'a'}],categories:[],transactions:[{id:1,date:'2026-01-01',time:'10:00',item:'=1+1',type:'expense',amount:10,account_id:1,category_id:null,description:'',created_at:''}]};
test('Sheets backup replaces and clears trailing rows in one request, with literal strings',async()=>{
 const result=await backup.syncToSheets(snapshot);assert.equal(result.synced,1);assert.equal(calls.length,1);
 const update=calls[0].requestBody.requests[0].updateCells;
 assert.equal(update.range.endRowIndex,1000);assert.equal(update.rows.length,2);
 assert.deepEqual(update.rows[1].values[3].userEnteredValue,{stringValue:'=1+1'});
});
test('failed atomic update does not advance the stored backup sequence',async()=>{
 fail=true;const result=await backup.syncToSheets({...snapshot,snapshot_seq:2});assert.ok(result.error);
 assert.equal((await backup.readSheetsState(getFirestore())).last_written_seq,1);
});
