/** Compare JSON-shaped settings structurally; storage may reorder dictionary keys.
 * Array order, value types, absent keys and additional keys remain significant.
 */
export function jsonEqual(left,right){
 if(left===right)return true;
 if(left===null||right===null||typeof left!=='object'||typeof right!=='object')return false;
 if(Array.isArray(left)!==Array.isArray(right))return false;
 if(Array.isArray(left)&&left.length!==right.length)return false;
 const keys=Object.keys(left);
 return keys.length===Object.keys(right).length&&keys.every(key=>
  Object.hasOwn(right,key)&&jsonEqual(left[key],right[key]));
}
