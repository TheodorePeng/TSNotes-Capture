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
