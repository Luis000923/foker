<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Model;

/** Reads the existing `books` table, which has no timestamps. */
class Book extends Model
{
    public $timestamps = false;

    protected $guarded = ['id'];
}
