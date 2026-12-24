<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Model;

/** Reads the existing `loans` table, which has no timestamps. */
class Loan extends Model
{
    public $timestamps = false;

    protected $guarded = ['id'];

    public function book(): \Illuminate\Database\Eloquent\Relations\BelongsTo
    {
        return $this->belongsTo(Book::class);
    }
}
