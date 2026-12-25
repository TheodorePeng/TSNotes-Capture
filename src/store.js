function database() {
  return new Promise((resolve,reject)=>{
    const request=indexedDB.open('tsnotes-capture',1)
    request.onupgradeneeded=()=>{
      request.result.createObjectStore('drafts',{keyPath:'key'})
      request.result.createObjectStore('images',{keyPath:'id'}).createIndex('draft','key')
    }
    request.onsuccess=()=>resolve(request.result)
    request.onerror=()=>reject(request.error)
  })
}

async function transaction(stores,mode,operation) {
  const db=await database()
  try {
    return await new Promise((resolve,reject)=>{
      const tx=db.transaction(stores,mode)
      let result
      tx.oncomplete=()=>resolve(result?.result)
      tx.onabort=()=>reject(tx.error ?? Error('草稿已更新，请保留本地文字并重新加载。'))
      try { result=operation(tx) } catch (error) { tx.abort(); reject(error) }
    })
  } finally { db.close() }
}

export const getDraft = key => transaction(['drafts'],'readonly',tx=>tx.objectStore('drafts').get(key))
export const listDrafts = () => transaction(['drafts'],'readonly',tx=>tx.objectStore('drafts').getAll())
export const imagesFor = key => transaction(['images'],'readonly',tx=>tx.objectStore('images').index('draft').getAll(key))

export const imageFor = id => transaction(['images'],'readonly',tx=>tx.objectStore('images').get(id))
export const imageKeysFor = key => transaction(['images'],'readonly',tx=>tx.objectStore('images').index('draft').getAllKeys(key))

export function saveDraft(draft,revision,image) {
  return transaction(['drafts','images'],'readwrite',tx=>{
    const drafts=tx.objectStore('drafts')
    const current=drafts.get(draft.key)
    current.onsuccess=()=>{
      if ((current.result?.revision ?? 0)!==revision) { tx.abort(); return }
      drafts.put(draft)
      if (image) tx.objectStore('images').put(image)
    }
  })
}

export function removeDraft(key,revision) {
  return transaction(['drafts','images'],'readwrite',tx=>{
    const drafts=tx.objectStore('drafts')
    const current=drafts.get(key)
    current.onsuccess=()=>{
      if (current.result?.revision!==revision) { tx.abort(); return }
      drafts.delete(key)
      const cursor=tx.objectStore('images').index('draft').openCursor(key)
      cursor.onsuccess=()=>{
        if (!cursor.result) return
        cursor.result.delete()
        cursor.result.continue()
      }
    }
  })
}


// Read references and inspect attachments in the same transaction. In cleanup
// mode, the caller also supplies the exact IDs shown in the confirmed preview.
export async function unreferencedImages(protectedDrafts, confirmedIds) {
  const db=await database()
  try {
    return await new Promise((resolve,reject)=>{
      const tx=db.transaction(['drafts','images'],confirmedIds ? 'readwrite' : 'readonly')
      const result={ids:[],bytes:0}
      const referenced=new Set()
      tx.oncomplete=()=>resolve(result)
      tx.onabort=()=>reject(tx.error ?? Error('图片清理未完成。'))
      const drafts=tx.objectStore('drafts').openCursor()
      drafts.onsuccess=()=>{
        const cursor=drafts.result
        if(cursor){
          // Include filenames in partially edited Markdown as well.
          for(const [id] of cursor.value.text.matchAll(/[a-f\d-]+\.webp/gi)){
            referenced.add(id.toLowerCase())
          }
          cursor.continue()
          return
        }
        const images=tx.objectStore('images').openCursor()
        images.onsuccess=()=>{
          const image=images.result
          if(!image)return
          const {id,key,blob}=image.value
          if(!protectedDrafts.has(key) && !referenced.has(id.toLowerCase()) &&
             (!confirmedIds || confirmedIds.has(id))){
            result.ids.push(id)
            result.bytes+=blob.size
            if(confirmedIds)image.delete()
          }
          image.continue()
        }
      }
    })
  } finally { db.close() }
}
