function getNextTargetDate(targetTz, targetHour, targetMinute = 0) {
  const now = new Date();
  
  for (let dayOffset = 0; dayOffset <= 3; dayOffset++) {
    const probe = new Date(now.getTime() + dayOffset * 86400000);
    // Format YYYY-MM-DD in target timezone
    const dateStr = new Intl.DateTimeFormat('en-CA', { timeZone: targetTz }).format(probe);
    const [y, m, d] = dateStr.split('-').map(Number);
    
    // We want the Date object that corresponds to y, m, d at targetHour:targetMinute in targetTz
    // Let's create an ISO string assuming UTC and adjust
    const iso = `${dateStr}T${String(targetHour).padStart(2, '0')}:${String(targetMinute).padStart(2, '0')}:00.000Z`;
    let utcEpoch = new Date(iso).getTime();
    
    // Calculate the exact offset of targetTz at that time
    const testDate = new Date(utcEpoch);
    const tzHourStr = new Intl.DateTimeFormat('en-US', { timeZone: targetTz, hour: 'numeric', hour12: false }).format(testDate);
    const tzMinStr = new Intl.DateTimeFormat('en-US', { timeZone: targetTz, minute: 'numeric' }).format(testDate);
    const tzHour = parseInt(tzHourStr, 10) % 24;
    const tzMin = parseInt(tzMinStr, 10);
    
    // Difference between target time and testDate in targetTz
    const diffMinutes = (targetHour * 60 + targetMinute) - (tzHour * 60 + tzMin);
    const finalDate = new Date(utcEpoch + diffMinutes * 60 * 1000);
    
    // Check if at least 15 minutes in future
    if (finalDate.getTime() - now.getTime() > 15 * 60 * 1000) {
      return finalDate;
    }
  }
  return new Date(now.getTime() + 2 * 3600000);
}

const usPrime = getNextTargetDate('America/New_York', 20, 30);
console.log('US Prime:');
console.log('  IST:', usPrime.toLocaleString('en-US', { timeZone: 'Asia/Kolkata', dateStyle: 'full', timeStyle: 'short' }));
console.log('  EST:', usPrime.toLocaleString('en-US', { timeZone: 'America/New_York', dateStyle: 'full', timeStyle: 'short' }));

const inDinner = getNextTargetDate('Asia/Kolkata', 20, 30);
console.log('\nIndia Dinner:');
console.log('  IST:', inDinner.toLocaleString('en-US', { timeZone: 'Asia/Kolkata', dateStyle: 'full', timeStyle: 'short' }));
console.log('  EST:', inDinner.toLocaleString('en-US', { timeZone: 'America/New_York', dateStyle: 'full', timeStyle: 'short' }));
